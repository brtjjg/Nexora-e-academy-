// routes/paypal.js
const express = require('express');
const router = express.Router();
const db = require('../db');
const { asyncHandler } = require('../utils');
const { requireAuth } = require('../middleware');

// ─────────────────────────────────────────────
// PAYPAL CONFIG
// ─────────────────────────────────────────────
const PAYPAL_API_BASE = process.env.PAYPAL_API_BASE || 'https://api-m.paypal.com';
const PAYPAL_CLIENT_ID = process.env.PAYPAL_CLIENT_ID;
const PAYPAL_CLIENT_SECRET = process.env.PAYPAL_CLIENT_SECRET;
const ACTIVATION_FEE = 0.75;

async function getPayPalAccessToken() {
    if (!PAYPAL_CLIENT_ID || !PAYPAL_CLIENT_SECRET) {
        throw new Error('PayPal credentials not configured');
    }
    const auth = Buffer.from(`${PAYPAL_CLIENT_ID}:${PAYPAL_CLIENT_SECRET}`).toString('base64');
    const res = await fetch(`${PAYPAL_API_BASE}/v1/oauth2/token`, {
        method: 'POST',
        headers: {
            'Authorization': `Basic ${auth}`,
            'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials',
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error_description || 'PayPal auth failed');
    return data.access_token;
}

// Records a PayPal payment once, even if the browser and the webhook both report it
async function recordOnce(orderId, work) {
    const client = await db.getClient();
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [orderId]);
        const found = await client.query('SELECT id FROM payments WHERE transaction_id = $1', [orderId]);
        if (!found.rows.length) await work(client);
        await client.query('COMMIT');
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

function recordCourse(userId, courseId, amount, orderId) {
    return recordOnce(orderId, async (client) => {
        await client.query(
            `INSERT INTO payments (user_id, course_id, amount, payment_type, payment_method, status, transaction_id, created_at)
             VALUES ($1, $2, $3, 'COURSE_PAYMENT', 'paypal', 'completed', $4, NOW())`,
            [userId, courseId, amount, orderId]);
        await client.query(
            `UPDATE enrollments SET total_course_paid = COALESCE(total_course_paid, 0) + $1
             WHERE user_id = $2 AND course_id = $3`,
            [amount, userId, courseId]);
    });
}

function recordActivation(userId, amount, orderId) {
    return recordOnce(orderId, async (client) => {
        await client.query(
            `INSERT INTO payments (user_id, amount, payment_type, payment_method, status, transaction_id, created_at)
             VALUES ($1, $2, 'ACTIVATION_FEE', 'paypal', 'completed', $3, NOW())`,
            [userId, amount, orderId]);
        await client.query('UPDATE users SET activation_fee_paid = TRUE WHERE id = $1', [userId]);
        await client.query(
            `UPDATE applications SET payment_status = 'paid', status = 'paid'
             WHERE user_id = $1 AND payment_status = 'unpaid'`, [userId]);
    });
}

// Asks PayPal whether a webhook message is genuine
async function isFromPayPal(req, event) {
    if (!process.env.PAYPAL_WEBHOOK_ID) return false;
    const token = await getPayPalAccessToken();
    const r = await fetch(`${PAYPAL_API_BASE}/v1/notifications/verify-webhook-signature`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            auth_algo: req.headers['paypal-auth-algo'],
            cert_url: req.headers['paypal-cert-url'],
            transmission_id: req.headers['paypal-transmission-id'],
            transmission_sig: req.headers['paypal-transmission-sig'],
            transmission_time: req.headers['paypal-transmission-time'],
            webhook_id: process.env.PAYPAL_WEBHOOK_ID,
            webhook_event: event,
        }),
    });
    const data = await r.json();
    return data.verification_status === 'SUCCESS';
}

// ─────────────────────────────────────────────
// COURSE PAYMENT
// ─────────────────────────────────────────────

router.post('/create-order', requireAuth, asyncHandler(async (req, res) => {
    const { course_id, amount } = req.body || {};
    if (!course_id || !amount) {
        return res.status(400).json({ error: 'Missing course_id or amount' });
    }

    const amt = parseFloat(amount);
    if (isNaN(amt) || amt <= 0) {
        return res.status(400).json({ error: 'Invalid amount' });
    }

    const due = await db.query(
        `SELECT c.price - COALESCE(e.total_course_paid, 0) AS remaining
         FROM enrollments e JOIN courses c ON c.id = e.course_id
         WHERE e.user_id = $1 AND e.course_id = $2`,
        [req.user.id, course_id]);
    if (!due.rows.length) return res.status(404).json({ error: 'You are not enrolled in this course' });
    if (amt > parseFloat(due.rows[0].remaining) + 0.001) {
        return res.status(400).json({ error: 'Amount is more than your balance' });
    }

    try {
        const accessToken = await getPayPalAccessToken();
        const orderRes = await fetch(`${PAYPAL_API_BASE}/v2/checkout/orders`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                intent: 'CAPTURE',
                purchase_units: [{
                    amount: { currency_code: 'USD', value: amt.toFixed(2) },
                    description: 'Nexora Academy - Course Payment',
                    custom_id: `course:${course_id}:${req.user.id}`,
                }],
            }),
        });
        const orderData = await orderRes.json();
        if (!orderRes.ok) {
            console.error('[paypal create-order]', orderData);
            throw new Error(orderData.message || 'Order creation failed');
        }
        res.json({ id: orderData.id });
    } catch (err) {
        console.error('[paypal create-order]', err.message);
        res.status(500).json({ error: 'Could not create PayPal order: ' + err.message });
    }
}));

router.post('/capture-order/:orderId', requireAuth, asyncHandler(async (req, res) => {
    const { orderId } = req.params;

    try {
        const accessToken = await getPayPalAccessToken();
        const captureRes = await fetch(`${PAYPAL_API_BASE}/v2/checkout/orders/${orderId}/capture`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
            },
        });
        const captureData = await captureRes.json();
        if (!captureRes.ok) throw new Error(captureData.message || 'Capture failed');
        if (captureData.status !== 'COMPLETED') throw new Error('Payment not completed');

        const customId = captureData.purchase_units?.[0]?.payments?.captures?.[0]?.custom_id
            || captureData.purchase_units?.[0]?.custom_id || '';
        const parts = String(customId).split(':');
        const courseId = parts[0] === 'course' ? parts[1] : null;
        const paidAmount = parseFloat(captureData.purchase_units?.[0]?.payments?.captures?.[0]?.amount?.value || '0');

        if (!courseId || !paidAmount) throw new Error('Could not determine course or amount');

        await recordCourse(req.user.id, courseId, paidAmount, orderId);

        const courseRes = await db.query('SELECT price FROM courses WHERE id = $1', [courseId]);
        const coursePrice = parseFloat(courseRes.rows[0]?.price || 0);
        const enrollRes = await db.query(
            `SELECT total_course_paid FROM enrollments WHERE user_id = $1 AND course_id = $2`,
            [req.user.id, courseId]
        );
        const totalPaid = parseFloat(enrollRes.rows[0]?.total_course_paid || 0);
        const remaining = Math.max(coursePrice - totalPaid, 0);
        const pct = coursePrice > 0 ? Math.min((totalPaid / coursePrice) * 100, 100) : 100;

        res.json({
            ok: true,
            amount: paidAmount,
            balances: { remaining_balance: remaining, payment_percentage: pct, total_paid: totalPaid },
        });
    } catch (err) {
        console.error('[paypal capture-order]', err.message);
        res.status(500).json({ error: 'Could not capture PayPal payment: ' + err.message });
    }
}));

// ─────────────────────────────────────────────
// ADMISSION FEE
// ─────────────────────────────────────────────

router.post('/create-activation-order', requireAuth, asyncHandler(async (req, res) => {
    try {
        const accessToken = await getPayPalAccessToken();
        const orderRes = await fetch(`${PAYPAL_API_BASE}/v2/checkout/orders`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                intent: 'CAPTURE',
                purchase_units: [{
                    amount: { currency_code: 'USD', value: ACTIVATION_FEE.toFixed(2) },
                    description: 'Nexora Academy - Admission Fee',
                    custom_id: `activation:${req.user.id}`,
                }],
            }),
        });
        const orderData = await orderRes.json();
        if (!orderRes.ok) throw new Error(orderData.message || 'Order creation failed');
        res.json({ id: orderData.id });
    } catch (err) {
        console.error('[paypal create-activation-order]', err.message);
        res.status(500).json({ error: 'Could not create PayPal order: ' + err.message });
    }
}));

router.post('/capture-activation-order/:orderId', requireAuth, asyncHandler(async (req, res) => {
    const { orderId } = req.params;

    try {
        const accessToken = await getPayPalAccessToken();
        const captureRes = await fetch(`${PAYPAL_API_BASE}/v2/checkout/orders/${orderId}/capture`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
            },
        });
        const captureData = await captureRes.json();
        if (!captureRes.ok) throw new Error(captureData.message || 'Capture failed');
        if (captureData.status !== 'COMPLETED') throw new Error('Payment not completed');

        const tag = captureData.purchase_units?.[0]?.payments?.captures?.[0]?.custom_id || '';
        if (tag !== `activation:${req.user.id}`) throw new Error('This order is not your admission fee');
        await recordActivation(req.user.id, ACTIVATION_FEE, orderId);

        res.json({ ok: true, amount: ACTIVATION_FEE });
    } catch (err) {
        console.error('[paypal capture-activation-order]', err.message);
        res.status(500).json({ error: 'Could not capture PayPal payment: ' + err.message });
    }
}));

// ─────────────────────────────────────────────
// WEBHOOK (no auth — PayPal calls this directly)
// ─────────────────────────────────────────────

router.post('/webhook', asyncHandler(async (req, res) => {
    res.status(200).send('OK');
    try {
        let event = req.body;
        if (Buffer.isBuffer(event)) event = JSON.parse(event.toString('utf8'));
        else if (typeof event === 'string') event = JSON.parse(event);

        if (!(await isFromPayPal(req, event))) {
            console.warn('[paypal-webhook] Ignored: not verified');
            return;
        }

        if (event.event_type === 'PAYMENT.CAPTURE.COMPLETED') {
            const resource = event.resource || {};
            const orderId = resource.supplementary_data?.related_ids?.order_id;
            const amount = parseFloat(resource.amount?.value || '0');
            const parts = String(resource.custom_id || '').split(':');
            if (!orderId || !amount) return;

            if (parts[0] === 'activation' && parts[1]) {
                await recordActivation(parts[1], amount, orderId);
            } else if (parts[0] === 'course' && parts[1] && parts[2]) {
                await recordCourse(parts[2], parts[1], amount, orderId);
            }
        }
    } catch (err) {
        console.error('[paypal-webhook]', err.message);
    }
}));

module.exports = router;
