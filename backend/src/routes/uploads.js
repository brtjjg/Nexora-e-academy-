const express = require('express');
const router = express.Router();
const multer = require('multer');
const crypto = require('crypto');
const db = require('../db');
const { asyncHandler } = require('../utils');
const { requireAuth, requireAdmin } = require('../middleware');
const { createClient } = require('@supabase/supabase-js');

// Initialize Supabase Client
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

const MAX_MB = parseInt(process.env.MAX_FILE_SIZE_MB, 10) || 500;

// Use memory storage instead of disk storage so files don't get lost on Render
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_MB * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const allowed = [
            'image/jpeg', 'image/png', 'image/webp', 'image/gif',
            'video/mp4', 'video/webm', 'video/quicktime', 'video/x-msvideo',
            'application/pdf',
            'application/msword',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        ];
        if (allowed.includes(file.mimetype)) return cb(null, true);
        console.warn('[upload] Rejected file type:', file.mimetype, file.originalname);
        cb(new Error('File type not allowed: ' + file.mimetype));
    },
});

// Helper function to upload to Supabase
async function uploadToSupabase(file, scope = 'misc') {
    const ext = file.originalname.split('.').pop().toLowerCase();
    const id = crypto.randomBytes(16).toString('hex');
    const storagePath = `${scope}/${Date.now()}-${id}.${ext}`;
    
    const { error } = await supabase.storage.from('nexora-videos').upload(storagePath, file.buffer, {
        contentType: file.mimetype,
        duplex: 'half' // Required for Node.js 18+ fetch
    });
    
    if (error) {
        console.error(`[upload] Supabase error (${scope}):`, error);
        throw new Error(error.message);
    }
    
    const { data } = supabase.storage.from('nexora-videos').getPublicUrl(storagePath);
    return { url: data.publicUrl, storagePath: storagePath };
}

// ============================================================
// Application documents (student registration)
// ============================================================
router.post('/application-document',
    requireAuth,
    upload.single('file'),
    asyncHandler(async (req, res) => {
        const { application_id, document_type } = req.query;
        if (!req.file) return res.status(400).json({ error: 'No file' });
        if (!['national_front','national_back','certificate','passport'].includes(document_type)) {
            return res.status(400).json({ error: 'Invalid document_type' });
        }
        const a = await db.query(
            `SELECT id FROM applications WHERE id = $1 AND user_id = $2`,
            [application_id, req.user.user_id]
        );
        if (!a.rows.length) return res.status(403).json({ error: 'Application not found' });

        // Upload to Supabase
        const { url, storagePath } = await uploadToSupabase(req.file, 'applications');

        const r = await db.query(
            `INSERT INTO application_documents
                (application_id, document_type, file_name, storage_path,
                 mime_type, file_size, status)
             VALUES ($1,$2,$3,$4,$5,$6,'pending')
             RETURNING id, document_type, file_name, storage_path, status, uploaded_at`,
            [application_id, document_type, req.file.originalname,
             storagePath, req.file.mimetype, req.file.size]
        );
        res.status(201).json({
            document: r.rows[0],
            url: url,
        });
    })
);

// ============================================================
// Lesson video (course builder)
// ============================================================
router.post('/lesson-video',
    requireAdmin,
    upload.single('file'),
    asyncHandler(async (req, res) => {
        if (!req.file) return res.status(400).json({ error: 'No file' });
        const { url, storagePath } = await uploadToSupabase(req.file, 'videos');
        
        console.log('[upload] lesson-video saved:', url, req.file.size, 'bytes');
        res.status(201).json({ path: url, storage_path: storagePath });
    })
);

// ============================================================
// Lesson attachment (PDF / image)
// ============================================================
router.post('/lesson-attachment',
    requireAdmin,
    upload.single('file'),
    asyncHandler(async (req, res) => {
        const { attachment_type } = req.query;
        if (!req.file) return res.status(400).json({ error: 'No file' });
        if (!['pdf','image'].includes(attachment_type)) {
            return res.status(400).json({ error: 'Invalid attachment_type' });
        }
        
        const { url, storagePath } = await uploadToSupabase(req.file, 'attachments');
        res.status(201).json({ path: url, storage_path: storagePath });
    })
);

// ============================================================
// Assignment submission file
// ============================================================
router.post('/assignment-file',
    requireAuth,
    upload.single('file'),
    asyncHandler(async (req, res) => {
        if (!req.file) return res.status(400).json({ error: 'No file' });
        
        const { url, storagePath } = await uploadToSupabase(req.file, 'assignments');
        res.status(201).json({
            path: url,
            storage_path: storagePath,
            file_name: req.file.originalname,
            file_type: req.file.mimetype,
            file_size: req.file.size,
        });
    })
);

// ============================================================
// Course cover image
// ============================================================
router.post('/course-cover',
    requireAdmin,
    upload.single('file'),
    asyncHandler(async (req, res) => {
        if (!req.file) return res.status(400).json({ error: 'No file' });
        
        const { url, storagePath } = await uploadToSupabase(req.file, 'covers');
        res.status(201).json({ path: url, storage_path: storagePath });
    })
);

// ============================================================
// Generic
// ============================================================
router.post('/generic',
    requireAdmin,
    upload.single('file'),
    asyncHandler(async (req, res) => {
        if (!req.file) return res.status(400).json({ error: 'No file' });
        
        const scope = req.query.scope || 'misc';
        const { url, storagePath } = await uploadToSupabase(req.file, scope);
        res.status(201).json({ path: url, storage_path: storagePath });
    })
);

module.exports = router;
