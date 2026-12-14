const express = require('express');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const config = require('./config');
const db = require('./db');
const { dispatchSend, graphUrl } = require('./services/send');
const { saveUpload, isAllowedMime, mediaTypeFor } = require('./services/uploads');
const { verifyToken, subscribeWebhook, subscribeAccount } = require('./services/connect');
const { telegramApi } = require('./services/telegram');
const { syncConnection } = require('./services/sync');
const waQr = require('./services/wa-qr');
const webhooklog = require('./services/webhooklog');
const dbSnapshot = require('./services/db-snapshot');
const ai = require('./services/ai');
const kbLearn = require('./services/kb-learn');
const { broadcast } = require('./realtime');

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxUploadBytes, files: 1 },
});

// ------------------------------------------------------------------ auth
function sign(agent) {
  return jwt.sign({ sub: agent.id, email: agent.email }, config.jwtSecret, {
    expiresIn: config.jwtExpiresIn,
  });
}

function requireAuth(req, res, next) {
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const decoded = jwt.verify(token, config.jwtSecret);
    const agent = db.findAgentById(decoded.sub);
    if (!agent) return res.status(401).json({ error: 'Agent not found' });
    req.agent = agent;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

const STAFF_ROLES = ['admin', 'owner'];

function isStaff(agent) {
  return !!agent && STAFF_ROLES.includes(agent.role);
}

function requireAdmin(req, res, next) {
  if (!isStaff(req.agent)) {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
}

// The owner is above admins: only the owner can create/promote/demote new admins.
function requireOwner(req, res, next) {
  if (req.agent.role !== 'owner') {
    return res.status(403).json({ error: 'Owner access required' });
  }
  next();
}

// Admin/owner can write any note; an assigned agent only on their own thread.
function requireNoteAccess(req, res, next) {
  if (isStaff(req.agent)) return next();
  const conversation = db.getConversation(req.params.id);
  if (conversation && conversation.assigned_agent_id === req.agent.id) return next();
  return res.status(403).json({ error: 'Only admin or the assigned agent can add notes' });
}

router.post('/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
  const agent = db.findAgentByEmail(String(email).toLowerCase().trim());
  if (!agent || !bcrypt.compareSync(password, agent.password_hash)) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  res.json({ token: sign(agent), agent: db.findAgentById(agent.id) });
});

router.get('/auth/me', requireAuth, (req, res) => res.json({ agent: req.agent }));

router.get('/auth/agents', requireAuth, (req, res) => res.json({ agents: db.listAgents() }));

// Diagnostic after deploy: DB counts + R2 snapshot status. This shows whether
// chats/agent attribution are persisting or not.
router.get('/db-status', requireAuth, requireAdmin, async (req, res) => {
  let forced = null;
  if (req.query.snapshot === '1') {
    forced = await dbSnapshot.snapshotNow('manual');
  }
  res.json({
    conversations: db.countConversations(),
    snapshot: dbSnapshot.getStatus(),
    forced_snapshot: forced,
  });
});

// -------------------------------------------------------------------- scripts
router.get('/scripts', requireAuth, (req, res) => {
  res.json({ scripts: db.listScripts() });
});

router.post('/scripts', requireAuth, requireAdmin, (req, res) => {
  const title = String((req.body && req.body.title) || '').trim();
  const body = String((req.body && req.body.body) || '').trim();
  if (!title) return res.status(400).json({ error: 'Title is required' });
  if (!body) return res.status(400).json({ error: 'Message is required' });
  const script = db.createScript({ title, body, createdBy: req.agent.id });
  res.status(201).json({ script });
});

router.patch('/scripts/:id', requireAuth, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid script id' });
  const existing = db.getScript(id);
  if (!existing) return res.status(404).json({ error: 'Script not found' });
  const patch = {};
  if (req.body && req.body.title !== undefined) {
    patch.title = String(req.body.title || '').trim();
    if (!patch.title) return res.status(400).json({ error: 'Title is required' });
  }
  if (req.body && req.body.body !== undefined) {
    patch.body = String(req.body.body || '').trim();
    if (!patch.body) return res.status(400).json({ error: 'Message is required' });
  }
  const script = db.updateScript(id, patch);
  res.json({ script });
});

router.delete('/scripts/:id', requireAuth, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid script id' });
  if (!db.deleteScript(id)) return res.status(404).json({ error: 'Script not found' });
  res.json({ ok: true });
});

// ------------------------------------------------------- AI knowledge base
// FAQs are stored in SQLite and are used live by the AI service - no code
// change or redeploy is needed after an admin edits them.
function faqInput(body, { partial = false } = {}) {
  const source = body || {};
  const output = {};
  if (!partial || source.question !== undefined) {
    const question = String(source.question || '').trim().slice(0, 2000);
    if (!question) return { error: 'Question is required' };
    output.question = question;
  }
  if (!partial || source.answer !== undefined) {
    const answer = String(source.answer || '').trim().slice(0, 20000);
    if (!answer) return { error: 'Answer is required' };
    output.answer = answer;
  }
  if (!partial || source.aliases !== undefined) {
    output.aliases = String(source.aliases || '').trim().slice(0, 5000);
  }
  if (!partial || source.category_id !== undefined || source.categoryId !== undefined) {
    const raw = source.category_id !== undefined ? source.category_id : source.categoryId;
    if (raw === null || raw === '' || raw === 'none' || raw === undefined) {
      output.categoryId = null;
    } else {
      const id = Number(raw);
      if (!Number.isFinite(id)) return { error: 'Invalid category' };
      if (!db.getFaqCategory(id)) return { error: 'Category not found' };
      output.categoryId = id;
    }
  }
  if (!partial || source.enabled !== undefined) {
    const value = source.enabled;
    output.enabled = !(value === false || value === 0 || value === '0' || value === 'false');
  }
  return { output };
}

router.get('/faqs', requireAuth, requireOwner, (req, res) => {
  const faqs = db.listFaqs({
    q: String(req.query.q || '').slice(0, 200),
    category: req.query.category || 'all',
    enabled: req.query.enabled || 'all',
    limit: req.query.limit,
  });
  res.json({
    faqs,
    categories: db.listFaqCategories(),
    stats: db.faqStats(),
  });
});

// --------------------------------------------------- FAQ import / export
function csvEscape(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function faqsToCsv(faqs) {
  const header = ['question', 'answer', 'category', 'aliases', 'enabled'];
  const lines = [header.join(',')];
  for (const faq of faqs) {
    lines.push(
      [
        csvEscape(faq.question),
        csvEscape(faq.answer),
        csvEscape(faq.category_name || ''),
        csvEscape(faq.aliases || ''),
        faq.enabled ? 'true' : 'false',
      ].join(',')
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const input = String(text || '').replace(/^\uFEFF/, '');

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (inQuotes) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && input[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.some((value) => String(value).trim() !== '')) rows.push(row);
      row = [];
    } else {
      field += char;
    }
  }
  row.push(field);
  if (row.some((value) => String(value).trim() !== '')) rows.push(row);
  return rows;
}

function csvItems(text) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const normalizeHeader = (value) =>
    String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  const headers = rows[0].map(normalizeHeader);
  const looksLikeHeader = headers.some((header) =>
    ['question', 'q', 'answer', 'a', 'category', 'aliases', 'enabled'].includes(header)
  );

  const pick = (row, names) => {
    for (const name of names) {
      const index = headers.indexOf(name);
      if (index !== -1) return row[index];
    }
    return undefined;
  };

  const body = looksLikeHeader ? rows.slice(1) : rows;
  return body
    .map((row) => {
      if (!looksLikeHeader) {
        return { question: row[0], answer: row[1], category: row[2], aliases: row[3], enabled: row[4] };
      }
      return {
        question: pick(row, ['question', 'questions', 'q']),
        answer: pick(row, ['answer', 'answers', 'a', 'reply']),
        category: pick(row, ['category', 'category_name', 'categoryname', 'group']),
        aliases: pick(row, ['aliases', 'keywords', 'variations', 'synonyms', 'alternative_questions']),
        enabled: pick(row, ['enabled', 'active', 'status']),
      };
    })
    .filter(Boolean);
}

function jsonItems(text) {
  const parsed = JSON.parse(text);
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed.faqs)) return parsed.faqs;
  if (Array.isArray(parsed.items)) return parsed.items;
  throw new Error('JSON must be an array of FAQs or an object with a "faqs" array');
}

function truthy(value) {
  if (value === undefined || value === null || value === '') return true;
  return !['false', '0', 'no', 'off', 'disabled', 'inactive'].includes(
    String(value).trim().toLowerCase()
  );
}

function importFaqItems(items, actorId) {
  let imported = 0;
  let updated = 0;
  let skipped = 0;
  const errors = [];

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index] || {};
    const question = String(item.question || item.q || '').trim().slice(0, 2000);
    const answer = String(item.answer || item.a || item.reply || '').trim().slice(0, 20000);
    if (!question || !answer) {
      skipped += 1;
      if (errors.length < 20) errors.push(`Row ${index + 1}: question and answer are required`);
      continue;
    }

    try {
      const hasCategory = item.category !== undefined || item.category_name !== undefined;
      const hasAliases = item.aliases !== undefined || item.keywords !== undefined;
      const hasEnabled = item.enabled !== undefined;

      let categoryId = null;
      const categoryName = String(item.category || item.category_name || '').trim().slice(0, 120);
      if (categoryName) {
        let category = db.findFaqCategoryByName(categoryName);
        if (!category) category = db.createFaqCategory({ name: categoryName });
        categoryId = category.id;
      }

      const aliasesValue = Array.isArray(item.aliases)
        ? item.aliases.join(', ')
        : String(item.aliases || item.keywords || '').trim();
      const enabled = truthy(item.enabled);

      const existing = db.findFaqByQuestion(question);
      if (existing) {
        // Partial imports (for example a JSON file with only question + answer)
        // must not silently wipe categories, aliases or the enabled flag.
        const patch = { answer, updatedBy: actorId };
        if (hasAliases) patch.aliases = aliasesValue;
        if (hasCategory) patch.categoryId = categoryId;
        if (hasEnabled) patch.enabled = enabled;
        db.updateFaq(existing.id, patch);
        updated += 1;
      } else {
        db.createFaq({
          question,
          answer,
          aliases: aliasesValue,
          categoryId,
          enabled,
          createdBy: actorId,
        });
        imported += 1;
      }
    } catch (error) {
      skipped += 1;
      if (errors.length < 20) errors.push(`Row ${index + 1}: ${error.message}`);
    }
  }

  return { imported, updated, skipped, errors };
}

router.get('/faqs/export', requireAuth, requireOwner, (req, res) => {
  const format = String(req.query.format || 'json').toLowerCase();
  const faqs = db.listFaqs({
    enabled: req.query.include_disabled === '0' ? true : 'all',
    limit: 2000,
  });
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

  if (format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="faqs-${stamp}.csv"`);
    return res.send(faqsToCsv(faqs));
  }

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="faqs-${stamp}.json"`);
  res.send(
    JSON.stringify(
      {
        version: 1,
        exported_at: new Date().toISOString(),
        faqs: faqs.map((faq) => ({
          question: faq.question,
          answer: faq.answer,
          category: faq.category_name || '',
          aliases: faq.aliases || '',
          enabled: faq.enabled,
        })),
      },
      null,
      2
    )
  );
});

router.post('/faqs/import', requireAuth, requireOwner, (req, res) => {
  const body = req.body || {};
  const raw = String(body.data || '').trim();
  if (!raw) return res.status(400).json({ error: 'Import data is required' });

  const format = ['json', 'csv', 'auto'].includes(String(body.format || '').toLowerCase())
    ? String(body.format || '').toLowerCase()
    : 'auto';

  let items;
  try {
    if (format === 'json') {
      items = jsonItems(raw);
    } else if (format === 'csv') {
      items = csvItems(raw);
    } else {
      const first = raw[0];
      if (first === '[' || first === '{') {
        items = jsonItems(raw);
      } else {
        try {
          items = jsonItems(raw);
        } catch {
          items = csvItems(raw);
        }
      }
    }
  } catch (error) {
    return res.status(400).json({ error: `Could not parse import file: ${error.message}` });
  }

  if (!Array.isArray(items) || !items.length) {
    return res.status(400).json({ error: 'No FAQ rows found in the import file' });
  }
  if (items.length > 5000) {
    return res.status(400).json({ error: 'Maximum 5000 FAQs per import' });
  }

  const result = importFaqItems(items, req.agent.id);
  broadcast('faqs', {});
  res.json({
    ok: true,
    ...result,
    total: items.length,
    stats: db.faqStats(),
  });
});

router.post('/faqs', requireAuth, requireOwner, (req, res) => {
  const { output, error } = faqInput(req.body || {});
  if (error) return res.status(400).json({ error });
  if (db.findFaqByQuestion(output.question)) {
    return res.status(409).json({ error: 'A FAQ with this question already exists' });
  }
  const faq = db.createFaq({ ...output, createdBy: req.agent.id });
  broadcast('faqs', {});
  res.status(201).json({ faq });
});

router.patch('/faqs/:id', requireAuth, requireOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid FAQ id' });
  const existing = db.getFaq(id);
  if (!existing) return res.status(404).json({ error: 'FAQ not found' });

  const { output, error } = faqInput(req.body || {}, { partial: true });
  if (error) return res.status(400).json({ error });

  if (output.question && output.question !== existing.question) {
    const duplicate = db.findFaqByQuestion(output.question);
    if (duplicate && duplicate.id !== id) {
      return res.status(409).json({ error: 'Another FAQ already uses this question' });
    }
  }

  const faq = db.updateFaq(id, { ...output, updatedBy: req.agent.id });
  broadcast('faqs', {});
  res.json({ faq });
});

router.delete('/faqs/:id', requireAuth, requireOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid FAQ id' });
  if (!db.deleteFaq(id)) return res.status(404).json({ error: 'FAQ not found' });
  broadcast('faqs', {});
  res.json({ ok: true });
});

// ------------------------------------------------------- FAQ categories
router.get('/faq-categories', requireAuth, requireOwner, (_req, res) => {
  res.json({ categories: db.listFaqCategories() });
});

router.post('/faq-categories', requireAuth, requireOwner, (req, res) => {
  const name = String((req.body && req.body.name) || '').trim().slice(0, 120);
  if (!name) return res.status(400).json({ error: 'Category name is required' });
  if (db.findFaqCategoryByName(name)) {
    return res.status(409).json({ error: 'This category already exists' });
  }
  const category = db.createFaqCategory({
    name,
    description: (req.body && req.body.description) || '',
  });
  broadcast('faqs', {});
  res.status(201).json({ category });
});

router.patch('/faq-categories/:id', requireAuth, requireOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid category id' });
  const existing = db.getFaqCategory(id);
  if (!existing) return res.status(404).json({ error: 'Category not found' });

  const body = req.body || {};
  if (body.name !== undefined) {
    const name = String(body.name || '').trim().slice(0, 120);
    if (!name) return res.status(400).json({ error: 'Category name is required' });
    const duplicate = db.findFaqCategoryByName(name);
    if (duplicate && duplicate.id !== id) {
      return res.status(409).json({ error: 'This category already exists' });
    }
  }
  const patch = {};
  if (body.name !== undefined) patch.name = String(body.name).trim();
  if (body.description !== undefined) patch.description = body.description;
  const category = db.updateFaqCategory(id, patch);
  broadcast('faqs', {});
  res.json({ category });
});

router.delete('/faq-categories/:id', requireAuth, requireOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid category id' });
  if (!db.deleteFaqCategory(id)) return res.status(404).json({ error: 'Category not found' });
  broadcast('faqs', {});
  res.json({ ok: true });
});

// ---------------------------------------------------- human support queue
router.get('/faq-misses', requireAuth, requireOwner, (req, res) => {
  res.json({
    misses: db.listFaqMisses({
      status: req.query.status || 'open',
      limit: req.query.limit,
    }),
    stats: db.faqStats(),
  });
});

router.patch('/faq-misses/:id', requireAuth, requireOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid queue id' });
  const body = req.body || {};
  if (body.status !== undefined && !['open', 'resolved', 'ignored'].includes(body.status)) {
    return res.status(400).json({ error: "status must be 'open', 'resolved' or 'ignored'" });
  }
  if (body.faq_id !== undefined && body.faq_id !== null) {
    const faqId = Number(body.faq_id);
    if (!Number.isFinite(faqId) || !db.getFaq(faqId)) {
      return res.status(400).json({ error: 'FAQ not found' });
    }
  }
  const miss = db.updateFaqMiss(id, {
    status: body.status,
    faqId: body.faq_id,
    resolvedBy: req.agent.id,
  });
  if (!miss) return res.status(404).json({ error: 'Queue item not found' });
  broadcast('faq-miss', { miss });
  res.json({ miss });
});

// --------------------------------------------------- learning from old chats
// Mine Q&A suggestions from past human replies. They stay pending until the
// owner approves them; nothing is sent to customers from this table.
router.post('/faq-candidates/scan', requireAuth, requireOwner, (_req, res) => {
  try {
    const result = kbLearn.scanOldChats();
    broadcast('faq-candidates', {});
    res.json({ ok: true, ...result });
  } catch (error) {
    res.status(500).json({ error: error.message || 'Scan failed' });
  }
});

router.get('/faq-candidates', requireAuth, requireOwner, (req, res) => {
  const candidates = db.listFaqCandidates({
    status: req.query.status || 'pending',
    limit: req.query.limit,
  });
  res.json({ candidates, stats: db.faqCandidateStats(), faqStats: db.faqStats() });
});

router.patch('/faq-candidates/:id', requireAuth, requireOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid suggestion id' });
  const candidate = db.getFaqCandidate(id);
  if (!candidate) return res.status(404).json({ error: 'Suggestion not found' });

  const body = req.body || {};
  const action = String(body.action || '').toLowerCase();
  const question = body.question !== undefined ? String(body.question).trim() : candidate.question;
  const answer = body.answer !== undefined ? String(body.answer).trim() : candidate.answer;
  const aliases = body.aliases !== undefined ? String(body.aliases).trim() : candidate.aliases;

  if (action === 'reject') {
    const updated = db.updateFaqCandidate(id, {
      question,
      answer,
      aliases,
      status: 'rejected',
      reviewedBy: req.agent.id,
    });
    broadcast('faq-candidates', {});
    return res.json({ candidate: updated });
  }

  if (action === 'approve') {
    if (!question || !answer) {
      return res.status(400).json({ error: 'Question and answer are required' });
    }

    // If this exact question is already approved, link to it instead of
    // creating a duplicate FAQ.
    const existing = db.findFaqByQuestion(question);
    if (existing) {
      const updated = db.updateFaqCandidate(id, {
        question,
        answer,
        aliases,
        status: 'approved',
        faqId: existing.id,
        reviewedBy: req.agent.id,
      });
      broadcast('faq-candidates', {});
      return res.json({ candidate: updated, faq: existing, linked: true });
    }

    let categoryId = null;
    if (body.category_id !== undefined && body.category_id !== null && body.category_id !== '') {
      categoryId = Number(body.category_id);
      if (!Number.isFinite(categoryId) || !db.getFaqCategory(categoryId)) {
        return res.status(400).json({ error: 'Category not found' });
      }
    }

    let faq;
    try {
      faq = db.createFaq({
        question,
        answer,
        aliases,
        categoryId,
        enabled: body.enabled !== false,
        createdBy: req.agent.id,
      });
    } catch (error) {
      return res.status(409).json({ error: error.message || 'Could not create FAQ' });
    }

    const updated = db.updateFaqCandidate(id, {
      question,
      answer,
      aliases,
      status: 'approved',
      faqId: faq.id,
      reviewedBy: req.agent.id,
    });
    broadcast('faqs', {});
    broadcast('faq-candidates', {});
    return res.json({ candidate: updated, faq });
  }

  // Plain edit while staying in the pending queue.
  try {
    const updated = db.updateFaqCandidate(id, { question, answer, aliases });
    broadcast('faq-candidates', {});
    res.json({ candidate: updated });
  } catch (error) {
    res.status(409).json({ error: error.message || 'Could not update suggestion' });
  }
});

router.delete('/faq-candidates/:id', requireAuth, requireOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid suggestion id' });
  if (!db.deleteFaqCandidate(id)) return res.status(404).json({ error: 'Suggestion not found' });
  broadcast('faq-candidates', {});
  res.json({ ok: true });
});

// ---------------------------------------------------------- AI settings
router.get('/ai/settings', requireAuth, requireOwner, (_req, res) => {
  res.json({ settings: ai.publicSettings(), stats: db.faqStats() });
});

router.put('/ai/settings', requireAuth, requireOwner, (req, res) => {
  ai.saveSettings(req.body || {});
  res.json({ ok: true, settings: ai.publicSettings() });
});

// Test the real answer engine without sending anything to the customer.
router.post('/ai/test', requireAuth, requireOwner, async (req, res) => {
  const message = String((req.body && req.body.message) || '').trim().slice(0, 4000);
  if (!message) return res.status(400).json({ error: 'Test message is required' });
  try {
    const result = await ai.answerQuestion(message);
    res.json({
      ...result,
      fallback_message: ai.getSettings().fallbackMessage,
    });
  } catch (error) {
    res.status(500).json({ error: error.message || 'AI test failed' });
  }
});

// ------------------------------------------------------------ conversations
router.get('/conversations', requireAuth, (req, res) => {
  // Agents only see chats assigned to them, also while searching. Admins and
  // the owner can search all chats (or use the agent filter).
  const agent = req.agent.role === 'agent' ? String(req.agent.id) : req.query.agent || 'all';
  const conversations = db.listConversations({
    status: req.query.status || 'all',
    channel: req.query.channel || 'all',
    unread: req.query.unread === '1' || req.query.unread === 'true',
    agent,
    q: String(req.query.q || '').slice(0, 200),
    limit: req.query.limit,
    includeDeleted: req.agent.role === 'owner',
  });
  res.json({ conversations });
});

// How many chats are assigned to each agent (admin/owner agent filter).
// NOTE: registered before /conversations/:id, otherwise it would be captured
// by that route.
router.get('/conversations/assignment-counts', requireAuth, (req, res) => {
  res.json(db.assignmentCounts());
});

// Header badge: just the total unread count (without the full list).
router.get('/conversations/unread-total', requireAuth, (req, res) => {
  res.json({ unread: db.unreadTotal() });
});

// Owner-only daily client report: new clients per channel per day. The client
// sends its UTC offset so "today" and the day columns follow its local calendar.
const REPORT_CHANNEL_LABELS = {
  facebook: 'Facebook',
  instagram: 'Instagram',
  whatsapp: 'WhatsApp',
  telegram: 'Telegram',
};

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function dailyClientsCsv(report) {
  const label = (key) => REPORT_CHANNEL_LABELS[key] || key;
  const header = ['Date', ...report.channels.map((channel) => label(channel.channel)), 'Total'];
  const lines = [header.map(csvCell).join(',')];
  for (const row of report.daily) {
    lines.push(
      [
        row.day,
        ...report.channels.map((channel) => row.by_channel[channel.channel] || 0),
        row.total,
      ]
        .map(csvCell)
        .join(',')
    );
  }
  lines.push(
    ['Total', ...report.channels.map((channel) => channel.total), report.total]
      .map(csvCell)
      .join(',')
  );
  return `${lines.join('\n')}\n`;
}

router.get('/reports/daily-clients', requireAuth, requireOwner, (req, res) => {
  const report = db.dailyClientReport({
    days: req.query.days,
    tzOffsetMinutes: req.query.tz_offset,
  });
  if (String(req.query.format || '').toLowerCase() === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="daily-clients-${report.from}-to-${report.to}.csv"`
    );
    return res.send(dailyClientsCsv(report));
  }
  res.json({ report });
});

// ------------------------------------------ WhatsApp Web QR (owner only)
// A separate personal-number channel: scan once, then send one message to a
// pasted list of contacts. Bulk sending is rate limited and capped server-side.
const WA_QR_LIMITS = {
  max_contacts: waQr.MAX_CONTACTS,
  min_delay_seconds: Math.round(waQr.MIN_DELAY_MS / 1000),
  max_delay_seconds: Math.round(waQr.MAX_DELAY_MS / 1000),
  default_delay_seconds: Math.round(waQr.DEFAULT_DELAY_MS / 1000),
  max_message_chars: waQr.MAX_MESSAGE_CHARS,
  max_caption_chars: waQr.MAX_CAPTION_CHARS,
};

router.get('/wa-qr/status', requireAuth, requireOwner, (_req, res) => {
  res.json({ status: waQr.getStatus(), jobs: waQr.listJobs(), limits: WA_QR_LIMITS });
});

router.post('/wa-qr/connect', requireAuth, requireOwner, async (_req, res) => {
  try {
    res.json({ status: await waQr.connect() });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Could not start WhatsApp' });
  }
});

router.post('/wa-qr/logout', requireAuth, requireOwner, async (_req, res) => {
  try {
    res.json({ status: await waQr.logout() });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Could not logout' });
  }
});

router.post('/wa-qr/bulk', requireAuth, requireOwner, async (req, res) => {
  try {
    const body = req.body || {};
    const job = await waQr.startBulk({
      numbers: body.numbers ?? body.contacts,
      message: body.message,
      defaultCountryCode: body.default_country_code,
      delaySeconds: body.delay_seconds,
      mediaUrl: body.media_url,
      mediaType: body.media_type,
    });
    res.status(202).json({ job });
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message || 'Could not start the bulk send' });
  }
});

router.get('/wa-qr/bulk/:id', requireAuth, requireOwner, (req, res) => {
  const job = waQr.getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Send job not found' });
  res.json({ job });
});

router.post('/wa-qr/bulk/:id/cancel', requireAuth, requireOwner, (req, res) => {
  const job = waQr.cancelJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Send job not found' });
  res.json({ job });
});

router.get('/conversations/:id', requireAuth, (req, res) => {
  const conversation = db.getConversation(req.params.id);
  if (!conversation) return res.status(404).json({ error: 'Conversation not found' });
  const isOwner = req.agent.role === 'owner';
  if (conversation.deleted_at && !isOwner) return res.status(404).json({ error: 'Conversation not found' });
  const messages = db.listMessages(conversation.id).filter((m) => isOwner || !m.deleted_at);
  res.json({ conversation, messages });
});

router.post('/conversations/:id/reply', requireAuth, async (req, res) => {
  const conversation = db.getConversation(req.params.id);
  if (!conversation) return res.status(404).json({ error: 'Conversation not found' });

  const body = (req.body && req.body.body || '').trim();
  const mediaType = (req.body && req.body.media_type || '').trim();
  const mediaUrl = (req.body && req.body.media_url || '').trim();
  const replyToId = (req.body && req.body.reply_to_id) ? Number(req.body.reply_to_id) : null;

  if (replyToId) {
    const quoted = db.getMessage(replyToId);
    if (!quoted || quoted.conversation_id !== conversation.id) {
      return res.status(400).json({ error: 'reply_to_id is not part of this conversation' });
    }
  }

  if (mediaUrl && !mediaType) {
    return res.status(400).json({ error: 'media_type is required when sending media' });
  }
  if (!mediaUrl && !body) {
    return res.status(400).json({ error: 'Reply body is required' });
  }

  const attachment = mediaUrl ? { type: mediaType, url: mediaUrl } : null;
  const result = await dispatchSend(conversation, conversation.external_id, body, attachment);

  if (!result.ok) {
    if (result.blocked) db.setConversationBlocked(conversation.id, true);
    const full = db.getConversation(conversation.id);
    if (result.blocked) broadcast('conversation', { conversation: full });
    // 429 = Meta's app-level rate limit, so the client can show the friendly
    // message and the user knows to wait instead of retrying instantly.
    const status = result.rate_limited ? 429 : 502;
    return res.status(status).json({
      error: result.error || 'Failed to send message',
      blocked: !!result.blocked,
      rate_limited: !!result.rate_limited,
      conversation: full,
    });
  }

  if (conversation.blocked) db.setConversationBlocked(conversation.id, false);
  const record = db.addMessage({
    conversationId: conversation.id,
    direction: 'outbound',
    body,
    type: mediaType || 'text',
    metaId: (result.data && result.data.message_id) || (result.data && result.data.message_id) || null,
    agentId: req.agent.id,
    mediaType: mediaType || null,
    mediaUrl: mediaUrl || null,
    replyToId: replyToId || null,
  });
  // Include the agent's name in the realtime broadcast too (so the owner can
  // see "who replied").
  record.agent_name = req.agent.name || null;

  // A real human reply closes any AI "no approved answer" queue item for this
  // chat. The admin also still sees it in the Knowledge Base queue history.
  const resolvedMisses = db.resolveFaqMissesForConversation(conversation.id, req.agent.id);
  if (resolvedMisses) broadcast('faq-miss-resolved', { conversation_id: conversation.id });

  const full = db.getConversation(conversation.id);
  broadcast('message', { conversation: full, message: record });
  res.json({ ok: true, message: record, conversation: full });
});

// Sent message "edit": Meta cannot change an already-sent message, so the
// corrected text becomes a new message and the old one is marked "(edited)".
// This way the correction reaches the customer.
router.post('/conversations/:id/messages/:messageId/edit', requireAuth, async (req, res) => {
  const conversation = db.getConversation(req.params.id);
  if (!conversation) return res.status(404).json({ error: 'Conversation not found' });

  const message = db.getMessage(Number(req.params.messageId));
  if (!message || message.conversation_id !== conversation.id) {
    return res.status(404).json({ error: 'Message not found in this conversation' });
  }
  if (message.direction !== 'outbound' || message.sender === 'note') {
    return res.status(400).json({ error: 'Only sent messages can be edited' });
  }
  if (!isStaff(req.agent) && message.agent_id !== req.agent.id) {
    return res.status(403).json({ error: 'Only the author or an admin can edit this message' });
  }

  const body = String((req.body && req.body.body) || '').trim();
  if (!body) return res.status(400).json({ error: 'Edited message body is required' });

  const result = await dispatchSend(conversation, conversation.external_id, body, null);
  if (!result.ok) {
    const status = result.rate_limited ? 429 : 502;
    return res.status(status).json({
      error: result.error || 'Failed to send edited message',
      rate_limited: !!result.rate_limited,
    });
  }

  const record = db.addMessage({
    conversationId: conversation.id,
    direction: 'outbound',
    body,
    type: 'text',
    metaId: (result.data && result.data.message_id) || null,
    agentId: req.agent.id,
  });
  record.agent_name = req.agent.name || null;
  const edited = db.markMessageEdited(message.id, record.id);

  const full = db.getConversation(conversation.id);
  broadcast('message', { conversation: full, message: record });
  broadcast('message-edited', { conversation_id: conversation.id, message: edited });
  res.json({ ok: true, message: record, edited });
});

// Upload media for later use in a reply. Returns a URL that is sendable to FB/IG.
router.post('/upload', requireAuth, (req, res) => {
  upload.single('file')(req, res, async (err) => {
    if (err) {
      return res.status(400).json({ error: `Upload failed: ${err.message}` });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'No file provided (field "file")' });
    }
    if (!isAllowedMime(req.file.mimetype)) {
      return res.status(400).json({ error: `File type not allowed: ${req.file.mimetype}` });
    }
    try {
      const saved = await saveUpload(req.file.buffer, req.file.originalname, req.file.mimetype);
      res.json({ ok: true, url: saved.url, media_type: mediaTypeFor(req.file.mimetype) });
    } catch (e) {
      console.error('Upload failed:', e.message);
      res.status(500).json({ error: `Upload failed: ${e.message}` });
    }
  });
});

router.post('/conversations/:id/assign', requireAuth, requireAdmin, (req, res) => {
  const conversation = db.getConversation(req.params.id);
  if (!conversation) return res.status(404).json({ error: 'Conversation not found' });
  const agentId = req.body && req.body.agent_id ? Number(req.body.agent_id) : null;
  const updated = db.setConversationAgent(conversation.id, agentId);

  const noteText = String((req.body && (req.body.note ?? req.body.body)) || '').trim();
  const mediaType = ((req.body && req.body.media_type) || '').trim();
  const mediaUrl = ((req.body && req.body.media_url) || '').trim();
  let note = null;
  if (noteText || mediaUrl) {
    note = db.addNoteMessage({
      conversationId: conversation.id,
      body: noteText,
      type: mediaUrl ? (mediaType || 'document') : 'text',
      mediaType: mediaUrl ? mediaType : null,
      mediaUrl: mediaUrl || null,
      agentId: req.agent.id,
    });
    broadcast('message', { conversation: updated, message: note });
  }

  broadcast('conversation', { conversation: updated });
  res.json({ conversation: updated, note });
});

router.post('/conversations/:id/note', requireAuth, requireNoteAccess, (req, res) => {
  const conversation = db.getConversation(req.params.id);
  if (!conversation) return res.status(404).json({ error: 'Conversation not found' });
  const noteText = String((req.body && (req.body.body ?? req.body.note)) || '').trim();
  const mediaType = ((req.body && req.body.media_type) || '').trim();
  const mediaUrl = ((req.body && req.body.media_url) || '').trim();
  if (!noteText && !mediaUrl) return res.status(400).json({ error: 'Note body or media required' });

  const note = db.addNoteMessage({
    conversationId: conversation.id,
    body: noteText,
    type: mediaUrl ? (mediaType || 'document') : 'text',
    mediaType: mediaUrl ? mediaType : null,
    mediaUrl: mediaUrl || null,
    agentId: req.agent.id,
  });

  broadcast('message', { conversation, message: note });
  res.json({ ok: true, note });
});

router.delete('/conversations/:id/notes/:messageId', requireAuth, (req, res) => {
  const conversation = db.getConversation(req.params.id);
  if (!conversation) return res.status(404).json({ error: 'Conversation not found' });
  const note = db.getNoteMessage(req.params.messageId);
  if (!note) return res.status(404).json({ error: 'Note not found' });
  if (!isStaff(req.agent) && note.agent_id !== req.agent.id) {
    return res.status(403).json({ error: 'Only the author or an admin can delete this note' });
  }
  db.deleteNoteMessage(note.id);
  broadcast('message-deleted', { conversation_id: conversation.id, message_id: note.id });
  res.json({ ok: true });
});

router.delete('/conversations/:id/messages/:messageId', requireAuth, (req, res) => {
  const conversation = db.getConversation(req.params.id);
  if (!conversation) return res.status(404).json({ error: 'Conversation not found' });
  const message = db.getMessage(Number(req.params.messageId));
  if (!message || message.conversation_id !== conversation.id) {
    return res.status(404).json({ error: 'Message not found in this conversation' });
  }
  const canDelete = isStaff(req.agent);
  if (!canDelete) return res.status(403).json({ error: 'Not allowed to delete this message' });
  const deleted = db.deleteMessage(message.id, { actorId: req.agent.id, actorName: req.agent.name });
  const updated = db.getConversation(conversation.id);
  // Broadcast redacted message for everyone; owner client gets full detail from response.
  // Soft-delete: broadcast redacted update; clients hide for non-owners.
  const redacted = (() => { const { deleted_body, deleted_media_type, deleted_media_url, ...rest } = deleted; return rest; })();
  broadcast('message-updated', { conversation_id: conversation.id, message: redacted });
  broadcast('conversation', { conversation: updated });
  res.json({ ok: true, message: req.agent.role === 'owner' ? deleted : { id: message.id, deleted: true } });
});

router.delete('/conversations/:id', requireAuth, (req, res) => {
  const conversation = db.getConversation(req.params.id);
  if (!conversation) return res.status(404).json({ error: 'Conversation not found' });
  if (!['owner', 'admin', 'agent'].includes(req.agent.role)) {
    return res.status(403).json({ error: 'Only owner/admin/agent can delete chats' });
  }
  if (req.agent.role === 'owner') {
    // The owner can permanently remove a chat. It disappears everywhere,
    // including the bot's own database and R2 snapshot.
    db.deleteConversation(conversation.id);
    broadcast('conversation-deleted', { conversation_id: conversation.id, hard: true });
    res.json({ ok: true, hard: true });
    return;
  }
  const updated = db.softDeleteConversation(conversation.id, { actorId: req.agent.id, actorName: req.agent.name });
  // Hide from non-owners, but let owner see deletion audit.
  broadcast('conversation-deleted', { conversation_id: conversation.id });
  broadcast('conversation', { conversation: updated, owner_only: true });
  res.json({ ok: true });
});

router.post('/conversations/:id/archive', requireAuth, (req, res) => {
  const conversation = db.getConversation(req.params.id);
  if (!conversation) return res.status(404).json({ error: 'Conversation not found' });
  const archived = !!req.body?.archived;
  const updated = db.setConversationArchived(conversation.id, archived);
  broadcast('conversation', { conversation: updated });
  res.json({ conversation: updated });
});

router.post('/conversations/:id/pin-chat', requireAuth, (req, res) => {
  const conversation = db.getConversation(req.params.id);
  if (!conversation) return res.status(404).json({ error: 'Conversation not found' });
  const pinned = !!req.body?.pinned;
  const updated = db.setConversationPinned(conversation.id, pinned);
  broadcast('conversation', { conversation: updated });
  res.json({ conversation: updated });
});

router.post('/conversations/:id/unread', requireAuth, (req, res) => {
  const conversation = db.getConversation(req.params.id);
  if (!conversation) return res.status(404).json({ error: 'Conversation not found' });
  const updated = db.setConversationUnread(conversation.id, 1);
  broadcast('conversation', { conversation: updated });
  res.json({ conversation: updated });
});

router.post('/conversations/:id/status', requireAuth, (req, res) => {
  const conversation = db.getConversation(req.params.id);
  if (!conversation) return res.status(404).json({ error: 'Conversation not found' });
  const status = (req.body && req.body.status) || 'open';
  if (!['open', 'pending', 'resolved'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }
  const updated = db.setConversationStatus(conversation.id, status);
  if (status === 'resolved') {
    const resolvedMisses = db.resolveFaqMissesForConversation(conversation.id, req.agent.id);
    if (resolvedMisses) broadcast('faq-miss-resolved', { conversation_id: conversation.id });
  }
  broadcast('conversation', { conversation: updated });
  res.json({ conversation: updated });
});

router.post('/conversations/:id/read', requireAuth, (req, res) => {
  const conversation = db.getConversation(req.params.id);
  if (!conversation) return res.status(404).json({ error: 'Conversation not found' });
  const updated = db.markConversationRead(conversation.id, req.agent.id);
  // The broadcast clears unread/red on other devices immediately too.
  broadcast('conversation', { conversation: updated });
  res.json({ ok: true });
});

router.post('/conversations/:id/pin', requireAuth, (req, res) => {
  const conversation = db.getConversation(req.params.id);
  if (!conversation) return res.status(404).json({ error: 'Conversation not found' });
  const messageId = req.body?.message_id;
  if (messageId) {
    const msg = db.getMessage(Number(messageId));
    if (!msg || msg.conversation_id !== conversation.id) {
      return res.status(404).json({ error: 'Message not found in this conversation' });
    }
    if (msg.sender === 'note') return res.status(400).json({ error: 'Notes cannot be pinned' });
  }
  const updated = db.setPinnedMessage(conversation.id, messageId ? Number(messageId) : null);
  broadcast('conversation', { conversation: updated });
  res.json({ conversation: updated });
});

// ------------------------------------------------------------ connections
// API credentials for Facebook / Instagram / WhatsApp / Telegram are added via
// the UI. Tokens are stored encrypted in the DB (server/services/crypto.js).

const CHANNELS = ['facebook', 'instagram', 'whatsapp', 'telegram'];

function readConnectionInput(body) {
  const channel = String(body.channel || '').toLowerCase();
  if (!CHANNELS.includes(channel)) {
    return { error: 'channel must be one of: facebook, instagram, whatsapp, telegram' };
  }
  const name = String(body.name || '').trim();
  if (!name) return { error: 'name is required' };

  const token = String(body.token || '').trim();
  const input = {
    channel,
    name,
    appId: String(body.app_id || '').trim(),
    accountId: String(body.account_id || '').trim(),
    token,
    verifyToken: String(body.verify_token || '').trim(),
    // Instagram Login tokens (IGAA...) use graph.instagram.com;
    // Facebook Login tokens (EAA...) use graph.facebook.com. The wrong host
    // gives "Cannot parse access token", so we detect it from the token.
    apiHost:
      channel === 'telegram'
        ? 'telegram'
        : channel === 'instagram' && token.startsWith('IGAA')
          ? 'instagram'
          : 'facebook',
    extra: {},
  };

  if (body.app_secret) input.appSecret = String(body.app_secret).trim();
  if (body.wa_own_number) {
    input.extra.wa_own_number = String(body.wa_own_number).replace(/\D/g, '');
  }

  // Required fields by channel
  if (channel === 'facebook' && !input.accountId) {
    return { error: 'account_id (Page ID) is required for Facebook' };
  }
  // Instagram Login tokens (IGAA...) can detect their professional account id
  // from /me, so account_id may be left blank there.
  if (channel === 'instagram' && !input.accountId && !input.token.startsWith('IGAA')) {
    return {
      error:
        'account_id (IG Account ID) is required for Instagram with a Facebook Login token. With an Instagram Login token (IGAA...) it is detected automatically.',
    };
  }
  if (channel === 'whatsapp' && !input.accountId) {
    return { error: 'account_id (Phone Number ID) is required for WhatsApp' };
  }
  // The Telegram bot id comes from getMe itself - account_id is optional.
  if (!input.token) {
    return { error: channel === 'telegram' ? 'token (Telegram bot token) is required' : 'token (access token) is required' };
  }

  return { input };
}

router.get('/connections', requireAuth, requireAdmin, (req, res) => {
  res.json({ connections: db.listConnections() });
});

router.post('/connections', requireAuth, requireAdmin, async (req, res) => {
  const { input, error } = readConnectionInput(req.body || {});
  if (error) return res.status(400).json({ error });

  let created = db.createConnection(input);

  // In Telegram, the bot id/username come from the token itself. The
  // connection still appears complete when account_id is left blank in the UI.
  if (created.channel === 'telegram') {
    const verified = await verifyToken('telegram', created);
    if (verified.ok && verified.id) {
      created = db.updateConnection(created.id, { accountId: String(verified.id) }) || created;
    }
  }

  // Instagram Login (IGAA...) tokens also know their own professional account
  // id via /me. Save it so webhooks match this connection exactly (and allow
  // adding the connection without hunting for the numeric ID).
  if (created.channel === 'instagram' && created.apiHost === 'instagram') {
    const verified = await verifyToken('instagram', created);
    if (verified.ok && verified.id) {
      created = db.updateConnection(created.id, { accountId: String(verified.id) }) || created;
    }
  }

  broadcast('connections', {});
  res.status(201).json({ connection: toPublic(created) });
});

router.patch('/connections/:id', requireAuth, requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const existing = db.getConnection(id);
  if (!existing) return res.status(404).json({ error: 'Connection not found' });

  const body = req.body || {};
  const patch = {};
  if (body.name !== undefined) patch.name = String(body.name).trim();
  if (body.app_id !== undefined) patch.appId = String(body.app_id).trim();
  if (body.account_id !== undefined) patch.accountId = String(body.account_id).trim();
  if (body.api_host !== undefined) patch.apiHost = body.api_host === 'instagram' ? 'instagram' : 'facebook';
  if (body.enabled !== undefined) patch.enabled = !!body.enabled;
  if (body.verify_token !== undefined) patch.verifyToken = String(body.verify_token).trim();

  // Only a submitted token replaces the old one; leaving it blank keeps the
  // old token.
  if (body.token) {
    patch.token = String(body.token).trim();
    // If a new IG token arrived, set the API host from the token type too.
    if (existing.channel === 'instagram') {
      patch.apiHost = patch.token.startsWith('IGAA') ? 'instagram' : 'facebook';
    }
  }
  if (body.app_secret) patch.appSecret = String(body.app_secret).trim();

  const extra = { ...existing.extra };
  if (body.wa_own_number !== undefined) {
    extra.wa_own_number = String(body.wa_own_number).replace(/\D/g, '');
  }
  patch.extra = extra;

  let updated = db.updateConnection(id, patch);
  // If an Instagram Login token was added (or the account id is blank), let the
  // token tell us which professional account it belongs to. This also fixes
  // connections that were switched from Facebook Login to Instagram Login.
  const newIgLoginToken = Boolean(body.token && String(body.token).trim().startsWith('IGAA'));
  if (
    updated &&
    updated.channel === 'instagram' &&
    updated.apiHost === 'instagram' &&
    (!updated.accountId || newIgLoginToken)
  ) {
    const verified = await verifyToken('instagram', updated);
    if (verified.ok && verified.id) {
      updated = db.updateConnection(id, { accountId: String(verified.id) }) || updated;
    }
  }
  broadcast('connections', {});
  res.json({ connection: toPublic(updated) });
});

router.delete('/connections/:id', requireAuth, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const existing = db.getConnection(id);
  if (!existing) return res.status(404).json({ error: 'Connection not found' });
  db.deleteConnection(id);
  broadcast('connections', {});
  res.json({ ok: true });
});

// Verifies the token and fetches the account name/ID - the "Test" button in the UI.
router.post('/connections/:id/verify', requireAuth, requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const conn = db.getConnection(id);
  if (!conn) return res.status(404).json({ error: 'Connection not found' });

  const result = await verifyToken(conn.channel, conn);
  if (!result.ok) {
    const status = result.rate_limited ? 429 : 400;
    return res.status(status).json({ error: result.error, rate_limited: !!result.rate_limited });
  }

  res.json({ ok: true, account: result });
});

// Meta only accepts a public HTTPS callback. Subscribing with URLs like
// localhost/ngrok-free does not work, so we reject them up front - otherwise
// Meta's error message is confusing.
function normalizeCallbackUrl(raw) {
  let url;
  try {
    url = new URL(String(raw).trim());
  } catch {
    return { error: 'callback_url is not a valid URL' };
  }
  if (url.protocol !== 'https:') {
    return { error: 'callback_url must use HTTPS (Meta only accepts public HTTPS)' };
  }
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '[::1]') {
    return { error: 'callback_url must be public - localhost does not work with Meta. Use ngrok or hosting.' };
  }
  if (host.endsWith('.local')) {
    return { error: 'callback_url must be public - a .local address does not work with Meta' };
  }
  return { value: url.origin + url.pathname.replace(/\/$/, '') };
}

// Subscribes the webhook to the Meta app.
router.post('/connections/:id/subscribe', requireAuth, requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const conn = db.getConnection(id);
  if (!conn) return res.status(404).json({ error: 'Connection not found' });

  const parsed = normalizeCallbackUrl((req.body && req.body.callback_url) || '');
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const callbackUrl = parsed.value;

  // Account-level first (link the page/IG to the app), then app-level webhook
  const accountResult = await subscribeAccount(conn.channel, conn);
  const hookResult = await subscribeWebhook(conn.channel, conn, callbackUrl);

  if (!hookResult.ok) {
    const status = /temporarily limiting/i.test(hookResult.error || '') ? 429 : 400;
    return res.status(status).json({
      error: hookResult.error,
      rate_limited: status === 429,
      account_linked: accountResult.ok ? accountResult.success : false,
      account_error: accountResult.ok ? null : accountResult.error,
    });
  }

  res.json({
    ok: true,
    account_linked: accountResult.ok ? accountResult.success : false,
    account_error: accountResult.ok ? null : accountResult.error,
    account_fields: accountResult.fields || null,
    webhook: hookResult.message,
    object: hookResult.object,
    fields: hookResult.fields || null,
  });
});

// Diagnostic: what the app-level and page/IG-level webhook subscriptions are on Meta.
router.get('/connections/:id/webhook-status', requireAuth, requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const conn = db.getConnection(id);
  if (!conn) return res.status(404).json({ error: 'Connection not found' });

  const out = {
    connection: {
      id: conn.id,
      channel: conn.channel,
      account_id: conn.accountId,
      app_id: conn.appId,
      api_host: conn.apiHost,
    },
  };

  try {
    if (conn.channel === 'telegram') {
      const info = await telegramApi(conn.token, 'getWebhookInfo', {});
      out.telegram_webhook = info.ok ? info.data : { error: info.error };
    }
    if (conn.channel === 'facebook' || conn.channel === 'instagram') {
      const host = conn.apiHost === 'instagram' ? 'instagram' : 'facebook';
      const node = conn.accountId || (conn.channel === 'instagram' && host === 'instagram' ? 'me' : conn.accountId);
      const url =
        `${graphUrl(host, `${node}/subscribed_apps`)}` +
        `?access_token=${encodeURIComponent(conn.token)}`;
      const r = await fetch(url);
      out.account_subscribed_apps = await r.json().catch(() => ({}));
    }
    if (conn.appId && conn.appSecret) {
      const appToken = `${conn.appId}|${conn.appSecret}`;
      const url =
        `${graphUrl('facebook', `${conn.appId}/subscriptions`)}` +
        `?access_token=${encodeURIComponent(appToken)}`;
      const r = await fetch(url);
      out.app_subscriptions = await r.json().catch(() => ({}));

      // Which app the token belongs to and when it expires (to diagnose a
      // host mismatch or the wrong app).
      const dbgUrl =
        `${graphUrl('facebook', 'debug_token')}` +
        `?input_token=${encodeURIComponent(conn.token)}` +
        `&access_token=${encodeURIComponent(appToken)}`;
      const dbg = await fetch(dbgUrl);
      out.token_debug = await dbg.json().catch(() => ({}));
    }
  } catch (e) {
    out.error = e.message;
  }

  res.json(out);
});

// Converts a short-lived USER token (from Graph API Explorer) into a
// long-lived page token, applies it to all Facebook/Instagram connections,
// then subscribes both to the webhook. The user only has to paste one token -
// the server does everything else.
router.post('/connections/refresh-page-token', requireAuth, requireOwner, async (req, res) => {
  const body = req.body || {};
  const userToken = String(body.user_token || '').trim();
  if (!userToken) return res.status(400).json({ error: 'user_token required' });
  if (!config.appId || !config.appSecret) {
    return res.status(400).json({ error: 'APP_ID / APP_SECRET are not set in the server env' });
  }

  const callbackUrl =
    String(body.callback_url || '').trim() || `https://${req.get('host')}/webhook`;

  try {
    // 1) short-lived user token -> long-lived user token (60 days)
    const exchangeUrl =
      `${graphUrl('facebook', 'oauth/access_token')}` +
      `?grant_type=fb_exchange_token` +
      `&client_id=${encodeURIComponent(config.appId)}` +
      `&client_secret=${encodeURIComponent(config.appSecret)}` +
      `&fb_exchange_token=${encodeURIComponent(userToken)}`;
    const exchange = await (await fetch(exchangeUrl)).json().catch(() => ({}));
    if (exchange.error || !exchange.access_token) {
      return res.status(400).json({
        step: 'exchange',
        error: (exchange.error && exchange.error.message) || 'Token exchange failed',
      });
    }

    // 2) the user's pages + their long-lived page tokens
    const pagesUrl =
      `${graphUrl('facebook', 'me/accounts')}` +
      `?fields=id,name,access_token&limit=100` +
      `&access_token=${encodeURIComponent(exchange.access_token)}`;
    const pagesData = await (await fetch(pagesUrl)).json().catch(() => ({}));
    if (pagesData.error) {
      return res.status(400).json({ step: 'accounts', error: pagesData.error.message });
    }
    const pages = Array.isArray(pagesData.data) ? pagesData.data : [];
    if (!pages.length) {
      return res.status(400).json({
        step: 'accounts',
        error: 'No Facebook Page was found with this token (check the pages_show_list permission)',
      });
    }

    const wantedPageId = String(body.page_id || config.pageId || '').trim();
    const page =
      pages.find((p) => p.id === wantedPageId && p.access_token) ||
      pages.find((p) => p.access_token) ||
      pages[0];
    if (!page || !page.access_token) {
      return res.status(400).json({ step: 'accounts', error: 'No Page access token was found' });
    }

    // 3) Get the Instagram business account id linked to the Page (if any)
    let igAccountId = null;
    try {
      const igUrl =
        `${graphUrl('facebook', page.id)}` +
        `?fields=instagram_business_account{id,username}` +
        `&access_token=${encodeURIComponent(page.access_token)}`;
      const igData = await (await fetch(igUrl)).json().catch(() => ({}));
      if (igData.instagram_business_account && igData.instagram_business_account.id) {
        igAccountId = igData.instagram_business_account.id;
      }
    } catch {
      /* no IG account linked - skip */
    }

    // 4) Move all FB/IG connections to the new page token
    const applied = [];
    for (const conn of db.listConnections()) {
      if (conn.channel === 'facebook') {
        db.updateConnection(conn.id, { token: page.access_token, apiHost: 'facebook' });
        applied.push(conn.id);
      } else if (conn.channel === 'instagram' && conn.api_host !== 'instagram') {
        // Only migrate Facebook-hosted Instagram connections. An Instagram
        // Login (IGAA...) connection is independent of the Facebook page and
        // must keep its own token.
        const patch = { token: page.access_token, apiHost: 'facebook' };
        if (igAccountId) patch.accountId = igAccountId;
        db.updateConnection(conn.id, patch);
        applied.push(conn.id);
      }
    }
    broadcast('connections', {});

    // 5) Webhook subscribe (account-level + app-level)
    const subscriptions = [];
    for (const id of applied) {
      const conn = db.getConnection(id);
      if (!conn) continue;
      const account = await subscribeAccount(conn.channel, conn);
      const hook = await subscribeWebhook(conn.channel, conn, callbackUrl);
      subscriptions.push({
        id,
        channel: conn.channel,
        account_linked: account.ok ? account.success : false,
        account_error: account.ok ? null : account.error,
        webhook: hook.ok ? hook.message : null,
        webhook_error: hook.ok ? null : hook.error,
      });
    }

    res.json({
      ok: true,
      page: { id: page.id, name: page.name },
      instagram_account_id: igAccountId,
      updated_connections: applied,
      subscriptions,
      // For Render env updates (owner-only route). The token is not included
      // in the default response.
      ...(body.reveal ? { page_token: page.access_token } : {}),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Debug: the latest webhook payloads received from Meta (owner-only). This
// shows whether Instagram messages are reaching the server or not.
router.get('/webhook/events', requireAuth, requireOwner, (_req, res) => {
  res.json({ events: webhooklog.list() });
});

// Import pre-existing (old) Facebook/Instagram conversations into the inbox.
// Meta does not give the full history, but the conversation list + last
// message (snippet) are available - that is enough for old chats to show up
// in the chat column.
router.post('/connections/:id/sync', requireAuth, requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const conn = db.getConnection(id);
  if (!conn) return res.status(404).json({ error: 'Connection not found' });
  if (conn.channel === 'telegram') {
    return res.status(400).json({
      error: 'Old chats cannot be imported in Telegram - the bot only receives new messages.',
    });
  }

  const result = await syncConnection(conn);
  const status = result.rate_limited ? 429 : result.error ? 400 : 200;
  res.status(status).json({ ok: !result.error, result, rate_limited: !!result.rate_limited });
});

// -------------------------------------------------------------- admin: agents
// An admin can only create agents; creating an admin requires the owner role.
router.post('/auth/agents', requireAuth, requireAdmin, (req, res) => {
  const { name, email, password, role } = req.body || {};
  if (!name || !email || !password) return res.status(400).json({ error: 'name, email, password required' });

  const requestedRole = role === undefined || role === null || role === '' ? 'agent' : String(role);
  if (!['agent', 'admin'].includes(requestedRole)) {
    return res.status(400).json({ error: "role must be 'agent' or 'admin'" });
  }
  if (requestedRole === 'admin' && req.agent.role !== 'owner') {
    return res.status(403).json({ error: 'Only the owner can create admins' });
  }

  const normalizedEmail = String(email).toLowerCase().trim();
  if (db.findAgentByEmail(normalizedEmail)) {
    return res.status(409).json({ error: 'Email already exists' });
  }
  res.json({ agent: db.createAgent(name, normalizedEmail, password, requestedRole) });
});

// Hide the token before sending a saved connection via the API.
function toPublic(conn) {
  if (!conn) return null;
  const list = db.listConnections();
  return list.find((c) => c.id === conn.id) || null;
}

router.delete('/auth/agents/:id', requireAuth, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (id === req.agent.id) return res.status(400).json({ error: 'Cannot delete your own account' });

  const target = db.findAgentById(id);
  if (!target) return res.status(404).json({ error: 'Agent not found' });
  if (target.role === 'owner') {
    return res.status(403).json({ error: 'Owner account cannot be deleted' });
  }
  if (target.role === 'admin' && req.agent.role !== 'owner') {
    return res.status(403).json({ error: 'Only the owner can delete admins' });
  }

  db.deleteAgent(id);
  broadcast('agents', {});
  res.json({ ok: true });
});

router.patch('/auth/agents/:id', requireAuth, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const agent = db.findAgentById(id);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });

  const body = req.body || {};

  if (agent.role === 'owner' && req.agent.role !== 'owner') {
    return res.status(403).json({ error: 'Only the owner can modify the owner account' });
  }

  // Only the owner can change roles. The owner cannot change their own role
  // (otherwise the system would have no owner) and cannot demote another owner.
  if (body.role !== undefined) {
    if (req.agent.role !== 'owner') {
      return res.status(403).json({ error: 'Only the owner can change roles' });
    }
    if (!['agent', 'admin'].includes(body.role)) {
      return res.status(400).json({ error: "role must be 'agent' or 'admin'" });
    }
    if (agent.role === 'owner') {
      return res.status(400).json({ error: 'Owner role cannot be changed' });
    }
    if (agent.id === req.agent.id) {
      return res.status(400).json({ error: 'Cannot change your own role' });
    }
    db.setAgentRole(id, body.role);
  }

  if (body.photo !== undefined) {
    db.setAgentPhoto(id, body.photo || '');
  }

  broadcast('agents', {});
  res.json({ agent: db.findAgentById(id) });
});

router.post('/translate', requireAuth, async (req, res) => {
  const text = String((req.body && req.body.text) || '').trim().slice(0, 4000);
  if (!text) return res.status(400).json({ error: 'Text is required' });
  try {
    // Free MyMemory API (no key). Fallback to Google gtx if needed.
    const mmUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=autodetect|en`;
    const r = await fetch(mmUrl, { signal: AbortSignal.timeout(10000), headers: { Accept: 'application/json' } });
    if (r.ok) {
      const data = await r.json();
      const translated = data?.responseData?.translatedText;
      if (translated && !/QUERY LENGTH LIMIT EXCEEDED|MYMEMORY WARNING/i.test(translated)) {
        return res.json({ translated, detected: data?.responseData?.detectedLanguage || 'auto' });
      }
    }
    const gUrl = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=${encodeURIComponent(text)}`;
    const g = await fetch(gUrl, { signal: AbortSignal.timeout(10000) });
    if (!g.ok) return res.status(502).json({ error: 'Translation failed' });
    const gd = await g.json();
    const translated = Array.isArray(gd?.[0]) ? gd[0].map((p) => p?.[0] || '').join('') : '';
    res.json({ translated: translated || text, detected: gd?.[2] || 'auto' });
  } catch (e) {
    res.status(502).json({ error: e.message || 'Translation failed' });
  }
});

module.exports = { router, requireAuth };