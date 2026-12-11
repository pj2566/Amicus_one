const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
require('dotenv').config();

const app = express();
app.set('trust proxy', 1);

app.use(helmet());
app.use(cors({
  origin: '*',
  credentials: true
}));
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  validate: { xForwardedForHeader: false }
});
app.use(limiter);

// Supabase Auth pass-through. Some Indian ISPs block *.supabase.co, which makes login
// fail in the browser with "Failed to fetch"; the frontend talks to /sb/auth/v1 here instead.
// Registered before express.json() so the raw body is forwarded untouched.
const PASS_REQUEST_HEADERS = ['apikey', 'authorization', 'content-type', 'accept', 'x-client-info', 'x-supabase-api-version'];
const DROP_RESPONSE_HEADERS = ['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'access-control-allow-origin', 'access-control-allow-credentials'];
app.use('/sb/auth/v1', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
  try {
    const headers = {};
    for (const h of PASS_REQUEST_HEADERS) if (req.headers[h]) headers[h] = req.headers[h];
    const upstream = await fetch(`${process.env.SUPABASE_URL}/auth/v1${req.url}`, {
      method: req.method,
      headers,
      body: ['GET', 'HEAD'].includes(req.method) || !req.body?.length ? undefined : req.body,
      redirect: 'manual'
    });
    res.status(upstream.status);
    upstream.headers.forEach((value, key) => { if (!DROP_RESPONSE_HEADERS.includes(key)) res.setHeader(key, value); });
    res.send(Buffer.from(await upstream.arrayBuffer()));
  } catch (err) {
    console.error('Supabase auth proxy error:', err.message);
    res.status(502).json({ error: 'Authentication service unreachable' });
  }
});

app.use(express.json());

const authRoutes = require('./routes/auth');
const documentRoutes = require('./routes/documents');
const adminRoutes = require('./routes/admin');
const categoryRoutes = require('./routes/categories');
const legalSectionsRoutes = require('./routes/legalSections');

app.use('/api/auth', authRoutes);
app.use('/api/documents', documentRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/categories', categoryRoutes);
app.use('/api/legal-sections', legalSectionsRoutes);
app.use('/api/lawgpt', require('./routes/lawgpt'));
app.use('/api/clients', require('./routes/clients'));
app.use('/api/billing', require('./routes/billing'));
app.use('/api/translate', require('./routes/translate'));
app.use('/api/firm', require('./routes/firm'));
app.use('/api/draft-review', require('./routes/draftreview'));

app.get('/api/health', (req, res) => {
  res.json({ status: 'OK', message: 'Legal AI Server is running' });
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`✅ Server running on port ${PORT}`);
});