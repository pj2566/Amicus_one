const express = require('express');
const router = express.Router();
const llm = require('../lib/llm');
const { toParagraphs, pdfParagraphs, translateParagraphs } = require('../lib/translation');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const supabase = require('../config/supabase');
// Credit limits are off unless CREDITS_ENFORCED=true: nothing is blocked or deducted
const CREDITS_ENFORCED = process.env.CREDITS_ENFORCED === 'true';

const INDIAN_LANGUAGES = ['Hindi', 'Marathi', 'Bengali', 'Tamil', 'Kannada', 'Telugu', 'Gujarati', 'Malayalam', 'Punjabi', 'Odia', 'Urdu'];
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

// ── Multer setup ───────────────────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 }, // 25MB — supports 100+ pages
  fileFilter: (req, file, cb) => {
    const allowed = [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/msword',
      'text/plain',
      ...IMAGE_TYPES,
    ];
    if (allowed.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported file type. Please upload PDF, DOCX, TXT or an image'));
    }
  },
});

// ── Auth middleware ────────────────────────────────────────
const authenticate = async (req, res, next) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token) return res.status(401).json({ error: 'No token' });
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return res.status(401).json({ error: 'Invalid token' });
    req.user = user;
    next();
  } catch (err) {
    res.status(401).json({ error: 'Auth failed' });
  }
};

// ── Helper: extract paragraphs from file ──────────────────
// Scanned PDFs (no text layer) and photos are transcribed by Gemini, which reads Indian scripts.
// Text-layer PDFs are split by layout so wrapped lines and page breaks don't become paragraphs.
const extractParagraphs = async (file) => {
  const mime = file.mimetype;
  if (mime === 'application/pdf') {
    const data = await pdfParse(file.buffer);
    const textPerPage = (data.text || '').replace(/\s+/g, '').length / Math.max(data.numpages || 1, 1);
    if (textPerPage >= 100) {
      const byLayout = await pdfParagraphs(file.buffer).catch(() => null);
      return { paragraphs: byLayout || toParagraphs(data.text, 'pdf'), scanned: false };
    }
    return { paragraphs: toParagraphs(await llm.transcribe(file.buffer, mime), 'text'), scanned: true };
  } else if (IMAGE_TYPES.includes(mime)) {
    return { paragraphs: toParagraphs(await llm.transcribe(file.buffer, mime), 'text'), scanned: true };
  } else if (
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    mime === 'application/msword'
  ) {
    const result = await mammoth.extractRawText({ buffer: file.buffer });
    return { paragraphs: toParagraphs(result.value, 'text'), scanned: false };
  } else if (mime === 'text/plain') {
    return { paragraphs: toParagraphs(file.buffer.toString('utf-8'), 'text'), scanned: false };
  }
  throw new Error('Unsupported file type');
};

// ── Credits: firm members draw from the firm pool, everyone else from their own balance ──
const getCreditSource = async (userId) => {
  const { data: profile } = await supabase
    .from('profiles')
    .select('credits, email, is_firm_member, firm_id')
    .eq('id', userId)
    .single();
  if (!profile) return null;
  if (profile.is_firm_member && profile.firm_id) {
    const { data: firm } = await supabase.from('firm_profiles').select('id, total_credits').eq('id', profile.firm_id).single();
    return { profile, firm, available: firm?.total_credits || 0 };
  }
  return { profile, firm: null, available: profile.credits || 0 };
};

// ── POST /api/translate/document ──────────────────────────
router.post('/document', authenticate, upload.single('file'), async (req, res) => {
  try {
    const sourceLanguage = req.body.sourceLanguage;
    const targetLanguage = req.body.targetLanguage || 'English';
    const file = req.file;

    if (!file) return res.status(400).json({ error: 'No file uploaded' });
    if (!sourceLanguage) return res.status(400).json({ error: 'Source language required' });

    const valid = ['English', ...INDIAN_LANGUAGES];
    if (!valid.includes(sourceLanguage) || !valid.includes(targetLanguage)) {
      return res.status(400).json({ error: 'Invalid language' });
    }
    if (sourceLanguage === targetLanguage || (sourceLanguage !== 'English' && targetLanguage !== 'English')) {
      return res.status(400).json({ error: 'Translation must be from or into English' });
    }

    const credits = await getCreditSource(req.user.id);
    if (!credits) return res.status(400).json({ error: 'Profile not found' });
    if (CREDITS_ENFORCED && credits.available <= 0) {
      return res.status(402).json({ error: credits.firm ? 'No firm credits remaining. Contact your firm admin.' : 'No credits remaining' });
    }

    // Extract paragraphs
    let paragraphs, scanned;
    try {
      ({ paragraphs, scanned } = await extractParagraphs(file));
    } catch (err) {
      return res.status(400).json({ error: 'Could not read file: ' + err.message });
    }

    const originalText = paragraphs.join('\n\n');
    if (!originalText || originalText.trim().length < 10) {
      return res.status(400).json({ error: 'File appears to be empty or unreadable' });
    }

    // Translate paragraph-for-paragraph so the output keeps the source's paragraph structure
    const translation = await translateParagraphs(paragraphs, sourceLanguage, targetLanguage);
    const translatedText = translation.paragraphs.join('\n\n');
    if (translation.untranslated) console.warn(`Translation left ${translation.untranslated} paragraph(s) untranslated`);

    // Deduct credit
    if (!CREDITS_ENFORCED) {
      // limits are off
    } else if (credits.firm) {
      await supabase.from('firm_profiles').update({ total_credits: credits.available - 1 }).eq('id', credits.firm.id);
    } else {
      await supabase.from('profiles').update({ credits: credits.available - 1 }).eq('id', req.user.id);
    }

    // Save to translated_documents
    const { data: savedDoc, error: saveError } = await supabase
      .from('translated_documents')
      .insert({
        user_id: req.user.id,
        user_email: credits.profile.email,
        original_file_name: file.originalname,
        source_language: sourceLanguage,
        target_language: targetLanguage,
        original_text: originalText.slice(0, 50000),
        translated_text: translatedText.slice(0, 100000),
        status: 'completed',
      })
      .select()
      .single();

    if (saveError) {
      console.error('Save error:', saveError);
    }

    res.json({
      success: true,
      documentId: savedDoc?.id,
      translatedText,
      sourceLanguage,
      targetLanguage,
      scanned,
      chunksProcessed: translation.batches,
      paragraphs: paragraphs.length,
      untranslatedParagraphs: translation.untranslated,
      creditsRemaining: credits.available - 1,
    });

  } catch (err) {
    console.error('Translation error:', err);
    res.status(500).json({ error: 'Translation failed: ' + err.message });
  }
});

// ── GET /api/translate/history ─────────────────────────────
router.get('/history', authenticate, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('translated_documents')
      .select('id, original_file_name, source_language, target_language, created_at, status')
      .eq('user_id', req.user.id)
      .order('created_at', { ascending: false })
      .limit(20);

    if (error) throw error;
    res.json({ success: true, documents: data || [] });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch history' });
  }
});

// ── GET /api/translate/history/:id ────────────────────────
router.get('/history/:id', authenticate, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('translated_documents')
      .select('*')
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .single();

    if (error || !data) return res.status(404).json({ error: 'Document not found' });
    res.json({ success: true, document: data });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch document' });
  }
});

module.exports = router;
