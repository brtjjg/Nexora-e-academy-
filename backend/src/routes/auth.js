// routes/auth.js
const express = require('express');
const router = express.Router();
const db = require('../db');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const { createClient } = require('@supabase/supabase-js');
const { asyncHandler, isValidEmail, isStrongPassword, logActivity } = require('../utils');
const {
    hashPassword, verifyPassword,
    createSession, deleteSession,
} = require('../auth');
const { requireAuth } = require('../middleware');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } }); // 5MB limit
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

// Mount the Google OAuth router on the same router
const authGoogleRouter = require('./auth-google');
router.use('/', authGoogleRouter);

const COOKIE_OPTS = {
    httpOnly: true,
    secure: true,
    sameSite: 'none',
    path: '/',
};

// POST /api/auth/register
router.post('/register', asyncHandler(async (req, res) => {
    const { username, email, password, full_name, phone, country,
            date_of_birth, course_interest } = req.body;

    if (!username || !email || !password || !full_name) {
        return res.status(400).json({ error: 'Missing required fields' });
    }
    if (!isValidEmail(email)) {
        return res.status(400).json({ error: 'Invalid email' });
    }
    if (!isStrongPassword(password)) {
        return res.status(400).json({
            error: 'Password must be 8+ chars, contain an uppercase letter and a number'
        });
    }

    const client = await db.getClient();
    try {
        await client.query('BEGIN');
        const hash = await hashPassword(password);
        const u = await client.query(
            `INSERT INTO users (username, email, password_hash, full_name, phone,
                                country, date_of_birth, role)
             VALUES ($1,$2,$3,$4,$5,$6,$7,'student')
             RETURNING id, username, email, full_name, role`,
            [username, email, hash, full_name, phone || null,
             country || null, date_of_birth || null]
        );
        await client.query(
            `INSERT INTO student_profiles (user_id, course_interest)
             VALUES ($1, $2)`,
            [u.rows[0].id, course_interest || null]
        );
        await logActivity(client, u.rows[0].id, 'account', 'Account Created', course_interest || '');
        await client.query('COMMIT');
        res.status(201).json({ user: u.rows[0] });
    } catch (err) {
        await client.query('ROLLBACK');
        if (err.code === '23505') {
            return res.status(409).json({ error: 'Email or username already taken' });
        }
        throw err;
    } finally {
        client.release();
    }
}));

// POST /api/auth/login
router.post('/login', asyncHandler(async (req, res) => {
    const { email, password } = req.body;
    if (!email || !password) {
        return res.status(400).json({ error: 'Email and password required' });
    }

    const r = await db.query(
        `SELECT id, password_hash, role, status FROM users WHERE email = $1`,
        [email]
    );
    if (!r.rows.length) {
        return res.status(401).json({ error: 'Invalid credentials' });
    }
    const user = r.rows[0];
    if (user.status !== 'active') {
        return res.status(403).json({ error: 'Account not active' });
    }

    const ok = await verifyPassword(password, user.password_hash);
    if (!ok) {
        return res.status(401).json({ error: 'Invalid credentials' });
    }

    const { token, expiresAt } = await createSession(
        user.id,
        req.ip,
        req.headers['user-agent']
    );
    res.cookie('session', token, { ...COOKIE_OPTS, expires: expiresAt });
    res.json({ ok: true, role: user.role });
}));

// GET /api/auth/me
router.get('/me', requireAuth, (req, res) => {
    res.json({ user: req.user });
});

// POST /api/auth/logout
router.post('/logout', asyncHandler(async (req, res) => {
    const token = req.cookies.session;
    if (token) await deleteSession(token);
    res.clearCookie('session', { path: '/' });
    res.json({ ok: true });
}));


// GET /api/auth/profile - Get full user details for the profile page
router.get('/profile', requireAuth, asyncHandler(async (req, res) => {
    const r = await db.query(`
        SELECT u.full_name, u.email, u.username, u.phone, u.country, u.date_of_birth, u.role, u.created_at,
               sp.admission_number, sp.course_interest
        FROM users u
        LEFT JOIN student_profiles sp ON sp.user_id = u.id
        WHERE u.id = $1
    `, [req.user.user_id]);

    if (!r.rows.length) return res.status(404).json({ error: 'Profile not found' });
    res.json({ profile: r.rows[0] });
}));

// POST /api/auth/profile/avatar - Upload profile picture
router.post('/profile/avatar', requireAuth, upload.single('avatar'), asyncHandler(async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No image provided' });
    
    // Create a unique filename
    const ext = req.file.originalname.split('.').pop();
    const filename = `avatars/${req.user.user_id}-${Date.now()}.${ext}`;
    
    // Upload to Supabase Storage (nexora-videos bucket)
    // FIXED: Added duplex: 'half' to prevent fetch failed errors in Node.js
    const { error } = await supabase.storage.from('nexora-videos').upload(filename, req.file.buffer, { 
        contentType: req.file.mimetype,
        duplex: 'half' 
    });
    
    if (error) throw new Error(error.message);
    
    // Get public URL
    const { data } = supabase.storage.from('nexora-videos').getPublicUrl(filename);
    
    // Save to Database
    await db.query(`UPDATE users SET avatar_url = $1 WHERE id = $2`, [data.publicUrl, req.user.user_id]);
    
    res.json({ ok: true, url: data.publicUrl });
}));

// GET /api/auth/studio-token
router.get('/studio-token', requireAuth, asyncHandler(async (req, res) => {
    if (!['admin', 'super_admin'].includes(req.user.role)) {
        return res.status(403).json({ error: 'Admin access required' });
    }

    const payload = {
        sub: req.user.user_id,
        email: req.user.email,
        role: req.user.role,
        iss: 'nexora-academy',
        aud: 'nexora-studio'
    };

    const secret = process.env.STUDIO_JWT_SECRET || 'my-super-secret-studio-key-2026';
    const token = jwt.sign(payload, secret, { expiresIn: '12h', algorithm: 'HS256' });
    res.json({ token });
}));

module.exports = router;
