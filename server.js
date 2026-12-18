import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';

app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

app.use((_req, res, next) => {
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self)');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});

// Simple in-memory LRU-ish cache for Met object metadata to keep browsing snappy
const objectCache = new Map();
const MAX_CACHE = 300;

function cacheSet(key, value) {
  if (objectCache.size >= MAX_CACHE) {
    const oldest = objectCache.keys().next().value;
    objectCache.delete(oldest);
  }
  objectCache.set(key, value);
}

// Serve pre-compressed GNM-v4 binary
const gnmBinGzPath = path.join(__dirname, 'public', 'gnm_v4_openxr.bin.gz');
app.get('/gnm_v4_openxr.bin', (req, res) => {
  if (!fs.existsSync(gnmBinGzPath)) {
    return res.status(404).send('GNM-v4 model asset not found');
  }
  const acceptEncoding = req.headers['accept-encoding'] || '';
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  if (acceptEncoding.includes('gzip')) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    return fs.createReadStream(gnmBinGzPath).pipe(res);
  }
  return fs.createReadStream(gnmBinGzPath).pipe(zlib.createGunzip()).pipe(res);
});

// Vendored Three.js & MediaPipe Tasks Vision
app.use(
  '/vendor/three',
  express.static(path.join(__dirname, 'node_modules', 'three'), {
    maxAge: '7d',
    immutable: true,
  })
);
app.use(
  '/vendor/mediapipe',
  express.static(path.join(__dirname, 'node_modules', '@mediapipe', 'tasks-vision'), {
    maxAge: '7d',
    immutable: true,
  })
);

// ---------------------------------------------------------------------------
// The Metropolitan Museum of Art Open Access API Proxy (v1.1 search + v1 objects + images)
// ---------------------------------------------------------------------------
const MET_API_BASE = 'https://collectionapi.metmuseum.org/public/collection';
const ALLOWED_IMG_HOSTS = new Set(['images.metmuseum.org', 'collectionapi.metmuseum.org']);

async function fetchMetObject(id) {
  if (objectCache.has(id)) return objectCache.get(id);
  const r = await fetch(`${MET_API_BASE}/v1/objects/${id}`, {
    headers: { 'User-Agent': 'LivingMetStudio/1.0' },
  });
  if (!r.ok) return null;
  const data = await r.json();
  if (!data || !data.objectID) return null;
  const slim = {
    objectID: data.objectID,
    title: data.title || 'Untitled Artwork',
    artistDisplayName: data.artistDisplayName || '',
    artistDisplayBio: data.artistDisplayBio || '',
    culture: data.culture || '',
    period: data.period || '',
    dynasty: data.dynasty || '',
    objectDate: data.objectDate || '',
    medium: data.medium || '',
    dimensions: data.dimensions || '',
    department: data.department || '',
    classification: data.classification || '',
    creditLine: data.creditLine || '',
    country: data.country || '',
    region: data.region || '',
    galleryNumber: data.GalleryNumber || '',
    objectURL: data.objectURL || `https://www.metmuseum.org/art/collection/search/${data.objectID}`,
    isPublicDomain: Boolean(data.isPublicDomain),
    primaryImageSmall: data.primaryImageSmall || data.primaryImage || '',
    primaryImage: data.primaryImage || data.primaryImageSmall || '',
    tags: Array.isArray(data.tags) ? data.tags.map((t) => t.term).filter(Boolean).slice(0, 8) : [],
  };
  cacheSet(id, slim);
  return slim;
}

app.get('/api/met/object/:id', async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid Met object ID' });
  }
  try {
    const obj = await fetchMetObject(id);
    if (!obj) return res.status(404).json({ error: 'Artwork not found' });
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.json(obj);
  } catch (err) {
    console.error('Met object fetch error:', err);
    return res.status(502).json({ error: 'Failed to reach The Met Collection API' });
  }
});

app.get('/api/met/search', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 120);
  if (!q) return res.json({ total: 0, items: [] });

  const dept = req.query.departmentId ? `&departmentId=${encodeURIComponent(String(req.query.departmentId))}` : '';
  const searchUrl = `${MET_API_BASE}/v1.1/search?hasImages=true&q=${encodeURIComponent(q)}${dept}`;

  try {
    const r = await fetch(searchUrl, {
      headers: { 'User-Agent': 'LivingMetStudio/1.0' },
    });
    if (!r.ok) {
      return res.status(502).json({ error: `Met search returned HTTP ${r.status}` });
    }
    const json = await r.json();
    const ids = Array.isArray(json.objectIDs) ? json.objectIDs.slice(0, 22) : [];

    // Fetch candidate details concurrently and filter to public domain with usable images
    const settled = await Promise.all(
      ids.map((id) => fetchMetObject(id).catch(() => null))
    );
    const items = settled
      .filter((o) => o && o.isPublicDomain && o.primaryImageSmall)
      .slice(0, 12);

    res.setHeader('Cache-Control', 'public, max-age=600');
    return res.json({ total: json.total || items.length, items });
  } catch (err) {
    console.error('Met search error:', err);
    return res.status(502).json({ error: 'Met search failed' });
  }
});

// Secure image proxy strictly whitelisted to official Met Museum image hosts (enables WebGL texture projection)
app.get('/api/met/image', async (req, res) => {
  const rawUrl = String(req.query.url || '');
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return res.status(400).send('Invalid image URL');
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_IMG_HOSTS.has(parsed.hostname)) {
    return res.status(403).send('Host not allowed');
  }
  try {
    const r = await fetch(parsed.toString(), {
      headers: { 'User-Agent': 'LivingMetStudio/1.0' },
    });
    if (!r.ok) return res.status(r.status).send('Image unavailable');
    const ct = r.headers.get('content-type') || 'image/jpeg';
    const buf = Buffer.from(await r.arrayBuffer());
    res.setHeader('Content-Type', ct);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.send(buf);
  } catch (err) {
    console.error('Met image proxy error:', err);
    return res.status(502).send('Image proxy failed');
  }
});

// ---------------------------------------------------------------------------
// Optional Live Gemini Character Conversation Endpoint (uses caller-supplied session key)
// ---------------------------------------------------------------------------
app.post('/api/chat', async (req, res) => {
  const userKey = String(req.headers['x-gemini-key'] || '').trim();
  const { artwork, message, history = [] } = req.body || {};
  if (!artwork || !message) {
    return res.status(400).json({ error: 'Missing artwork or message' });
  }
  if (!userKey) {
    return res.status(400).json({ error: 'No Gemini API key provided' });
  }

  const systemPrompt = [
    `You are the living, speaking 3D head of the artwork "${artwork.title}" from The Metropolitan Museum of Art in New York.`,
    artwork.artistDisplayName ? `Creator: ${artwork.artistDisplayName} (${artwork.artistDisplayBio || ''}).` : '',
    artwork.culture ? `Culture / Period: ${artwork.culture}${artwork.period ? ', ' + artwork.period : ''}.` : '',
    artwork.objectDate ? `Created around: ${artwork.objectDate}.` : '',
    artwork.medium ? `Medium: ${artwork.medium}.` : '',
    artwork.creditLine ? `Provenance / Credit: ${artwork.creditLine}.` : '',
    artwork.persona ? `Character voice & personality: ${artwork.persona}` : '',
    'Speak warmly in the FIRST PERSON as this sculpture or portrait come to life.',
    'Keep answers concise (2 to 4 vivid, spoken sentences—ideal for speaking aloud with lip-sync).',
    'Never use markdown formatting, asterisks, bullet lists, or stage directions—only natural spoken prose.',
    'Also prefix your response with one mood tag in brackets chosen from [neutral], [warm], [thoughtful], [amused], [surprised], [solemn], followed by a space and your spoken reply.',
  ].filter(Boolean).join(' ');

  const contents = [];
  const trimmedHistory = Array.isArray(history) ? history.slice(-6) : [];
  for (const turn of trimmedHistory) {
    if (!turn || !turn.text) continue;
    contents.push({
      role: turn.role === 'model' ? 'model' : 'user',
      parts: [{ text: String(turn.text).slice(0, 600) }],
    });
  }
  contents.push({ role: 'user', parts: [{ text: String(message).slice(0, 600) }] });

  try {
    const apiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(userKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents,
          generationConfig: {
            temperature: 0.82,
            maxOutputTokens: 220,
          },
        }),
      }
    );

    if (!apiRes.ok) {
      const errText = await apiRes.text().catch(() => '');
      return res.status(apiRes.status).json({
        error: `Gemini API returned HTTP ${apiRes.status}`,
        detail: errText.slice(0, 200),
      });
    }

    const data = await apiRes.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
    if (!rawText) {
      return res.status(502).json({ error: 'Empty response from Gemini' });
    }

    let mood = 'warm';
    let reply = rawText;
    const match = rawText.match(/^\[(neutral|warm|thoughtful|amused|surprised|solemn)\]\s*/i);
    if (match) {
      mood = match[1].toLowerCase();
      reply = rawText.slice(match[0].length).trim();
    }

    return res.json({ reply, mood, provider: 'gemini' });
  } catch (err) {
    console.error('Gemini chat error:', err);
    return res.status(502).json({ error: 'Failed to reach Gemini API' });
  }
});

// Serve static frontend assets (no-cache on code so updates load immediately)
app.use(
  express.static(path.join(__dirname, 'public'), {
    setHeaders(res, filePath) {
      if (filePath.endsWith('.task') || filePath.endsWith('.json')) {
        res.setHeader('Cache-Control', 'public, max-age=86400');
      } else {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  })
);

app.get('/healthz', (_req, res) => {
  res.json({ ok: true });
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`Living Met listening at http://localhost:${PORT}`);
});
