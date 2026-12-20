const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const app = express();
const PORT = process.env.PORT || 3000;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const sqlite = new DatabaseSync(path.join(__dirname, 'aimath.db'));

const db = {
  exec: (sql) => sqlite.exec(sql),
  prepare: (sql) => sqlite.prepare(sql),
  transaction: (fn) => () => {
    sqlite.exec('BEGIN');
    try {
      const res = fn();
      sqlite.exec('COMMIT');
      return res;
    } catch (e) {
      sqlite.exec('ROLLBACK');
      throw e;
    }
  }
};

app.use(express.json({ limit: '512kb' }));
app.use(express.static(path.join(__dirname, 'public')));

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('student', 'teacher')),
    pass_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS classes (
    id TEXT PRIMARY KEY,
    teacher_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    grade INTEGER NOT NULL,
    code TEXT UNIQUE NOT NULL
  );

  CREATE TABLE IF NOT EXISTS class_members (
    class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
    student_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (class_id, student_id)
  );

  CREATE TABLE IF NOT EXISTS attempts (
    id TEXT PRIMARY KEY,
    student_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('in_progress', 'completed')),
    questions_json TEXT NOT NULL,
    correct INTEGER,
    total INTEGER NOT NULL,
    percent REAL,
    level TEXT,
    skills_json TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS applied_ops (
    attempt_id TEXT NOT NULL,
    op_id TEXT NOT NULL,
    PRIMARY KEY (attempt_id, op_id)
  );
`);

const CAT_SHORT = [
  'арифметикалық амалдар',
  'жақшаларды ашу',
  'ұқсас мүшелерді біріктіру',
  'теңдеуді түрлендіру',
  'бөлшектермен жұмыс'
];

function parseExpr(s) {
  s = String(s).replace(/\s+/g, '').replace(/[−–—]/g, '-').replace(/[×·]/g, '*').replace(/[:÷]/g, '/');
  let i = 0;
  function E() {
    let r = T();
    while (s[i] === '+' || s[i] === '-') {
      const o = s[i++], t = T();
      r = o === '+' ? [r[0] + t[0], r[1] + t[1]] : [r[0] - t[0], r[1] - t[1]];
    }
    return r;
  }
  function T() {
    let r = U();
    while (i < s.length && /[*\/(x\d]/.test(s[i])) {
      let o = '*';
      if (s[i] === '*' || s[i] === '/') o = s[i++];
      const u = U();
      if (o === '*') {
        if (r[0] && u[0]) throw new Error('Non-linear');
        r = [r[0] * u[1] + r[1] * u[0], r[1] * u[1]];
      } else {
        if (u[0] || !u[1]) throw new Error('Invalid division');
        r = [r[0] / u[1], r[1] / u[1]];
      }
    }
    return r;
  }
  function U() {
    const c = s[i];
    if (c === '-') { i++; const u = U(); return [-u[0], -u[1]]; }
    if (c === '+') { i++; return U(); }
    if (c === '(') {
      i++;
      const r = E();
      if (s[i++] !== ')') throw new Error('Missing paren');
      return r;
    }
    if (c === 'x') { i++; return [1, 0]; }
    const m = s.slice(i).match(/^\d+([.,]\d+)?/);
    if (!m) throw new Error('Bad token');
    i += m[0].length;
    return [0, parseFloat(m[0].replace(',', '.'))];
  }
  const r = E();
  if (i < s.length) throw new Error('Trailing chars');
  return r;
}

function solveLinear(eq) {
  const parts = eq.replace(/[хХ]/g, 'x').toLowerCase().split('=');
  if (parts.length !== 2) throw new Error('Bad equation');
  const L = parseExpr(parts[0]);
  const R = parseExpr(parts[1]);
  const a = L[0] - R[0];
  const b = R[1] - L[1];
  if (Math.abs(a) < 1e-9) throw new Error('No unique solution');
  return Math.round((b / a) * 1e9) / 1e9;
}

const RAW_Q = [
  ['x+5=12', 0], ['x-7=3', 0], ['3x=18', 0], ['x/4=5', 0],
  ['2x+3=11', 3], ['4x-3=21', 3], ['3x+7=x+15', 3], ['7x-2=4x+13', 3],
  ['3(x+2)=12', 1], ['2(x-3)=10', 1], ['4(x+1)=2x+12', 1], ['5(2x-1)=3(x+3)', 1],
  ['2x+3x-4=11', 2], ['6x-2x+5=x+14', 2], ['8x-3-2x=4x+9', 2],
  ['x/3+2=5', 4], ['(x+1)/2=4', 4], ['x/2+x/3=10', 4],
  ['3(x-1)+2x=2(x+4)+4', 3], ['(2x-1)/3=(x+2)/2', 4]
];

function buildQuestions() {
  return RAW_Q.map(([equation, topic], pos) => {
    const c = solveLinear(equation);
    const distractors = [c + 1, c - 1, -c, 2 * c, c + 2, c - 2]
      .filter((v, idx, arr) => v !== c && arr.indexOf(v) === idx)
      .slice(0, 3);
    const ci = (pos * 3 + 1) % 4;
    const options = [...distractors];
    options.splice(ci, 0, c);
    return { pos, equation, topic, options, correct: ci, choice: null };
  });
}

function getLevel(percent) {
  if (percent < 50) return 'basic';
  if (percent < 80) return 'intermediate';
  return 'advanced';
}

const uid = () => crypto.randomUUID();
const randCode = () => crypto.randomBytes(3).toString('hex').toUpperCase();

function hashPass(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPass(password, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const check = crypto.scryptSync(password, salt, 64);
  const orig = Buffer.from(hash, 'hex');
  if (check.length !== orig.length) return false;
  return crypto.timingSafeEqual(check, orig);
}

function parseCookies(req) {
  const h = req.headers.cookie || '';
  return Object.fromEntries(
    h.split(';')
      .map(part => part.trim())
      .filter(Boolean)
      .map(part => {
        const idx = part.indexOf('=');
        return idx < 0 ? [part, ''] : [part.slice(0, idx), decodeURIComponent(part.slice(idx + 1))];
      })
  );
}

function setSessionCookie(res, token) {
  const maxAge = 60 * 60 * 24 * 14;
  res.setHeader(
    'Set-Cookie',
    `aimath_sid=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}`
  );
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', 'aimath_sid=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0');
}

function getStudentGrade(studentId, requestedGrade) {
  const reqGrade = Number(requestedGrade);
  const rows = db.prepare(`
    SELECT c.grade
    FROM class_members cm
    JOIN classes c ON c.id = cm.class_id
    WHERE cm.student_id = ?
    ORDER BY c.rowid DESC
  `).all(studentId);

  if (reqGrade >= 5 && reqGrade <= 11 && rows.some(r => Number(r.grade) === reqGrade)) {
    return reqGrade;
  }
  if (rows.length > 0) {
    return Number(rows[0].grade);
  }
  if (reqGrade >= 5 && reqGrade <= 11) {
    return reqGrade;
  }
  return 7;
}function getCurrentUser(req) {
  const cookies = parseCookies(req);
  const token = cookies.aimath_sid;
  if (!token) return null;
  const row = db.prepare(`
    SELECT u.id, u.email, u.name, u.role
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token = ? AND s.expires_at > ?
  `).get(token, Date.now());
  return row || null;
}

function requireAuth(req, res, next) {
  const user = getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Кіру қажет' });
  req.user = user;
  next();
}

function requireRole(role) {
  return (req, res, next) => {
    if (!req.user || req.user.role !== role) {
      return res.status(403).json({ error: 'Қол жетімсіз рөл' });
    }
    next();
  };
}

function formatAttempt(row) {
  const questions = JSON.parse(row.questions_json);
  return {
    id: row.id,
    status: row.status,
    questions: questions.map(q => ({
      pos: q.pos,
      equation: q.equation,
      topic: q.topic,
      options: q.options,
      choice: q.choice,
      ...(row.status === 'completed' ? { correct: q.correct, ok: q.choice === q.correct } : {})
    })),
    correct: row.correct,
    total: row.total,
    percent: row.percent,
    level: row.level,
    skills: row.skills_json ? JSON.parse(row.skills_json) : [],
    startedAt: row.started_at,
    finished: row.finished_at
  };
}

app.get('/api/me', (req, res) => {
  res.json({ user: getCurrentUser(req) });
});

app.post('/api/register', (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const name = String(req.body?.name || '').trim() || email.split('@')[0] || 'Пайдаланушы';
  const role = req.body?.role === 'teacher' ? 'teacher' : 'student';

  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: 'Жарамды email енгізіңіз' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'Құпиясөз кемінде 8 таңбадан тұруы керек' });
  }

  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) {
    return res.status(409).json({ error: 'Бұл email тіркелген' });
  }

  const id = uid();
  db.prepare(
    'INSERT INTO users (id, email, name, role, pass_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, email, name.slice(0, 60), role, hashPass(password), Date.now());

  const token = uid();
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(
    token,
    id,
    Date.now() + 14 * 24 * 3600 * 1000
  );
  setSessionCookie(res, token);
  res.json({ user: { id, email, name: name.slice(0, 60), role } });
});

app.post('/api/login', (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const user = db.prepare('SELECT id, email, name, role, pass_hash FROM users WHERE email = ?').get(email);
  if (!user || !verifyPass(password, user.pass_hash)) {
    return res.status(401).json({ error: 'Email немесе құпиясөз қате' });
  }

  const token = uid();
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(
    token,
    user.id,
    Date.now() + 14 * 24 * 3600 * 1000
  );
  setSessionCookie(res, token);
  res.json({ user: { id: user.id, email: user.email, name: user.name, role: user.role } });
});

app.post('/api/logout', (req, res) => {
  const cookies = parseCookies(req);
  if (cookies.aimath_sid) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(cookies.aimath_sid);
  }
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.post('/api/reset/request', (req, res) => {
  res.json({ ok: true });
});

app.post('/api/reset/confirm', (req, res) => {
  res.status(400).json({ error: 'Құпиясөзді қалпына келтіру пошта қызметі әлі қосылмаған' });
});

app.post('/api/chat', async (req, res) => {
  const message = String(req.body?.message || '').trim();
  const grade = Number(req.body?.grade) || 7;
  const history = Array.isArray(req.body?.history) ? req.body.history.slice(-8) : [];

  if (!message) {
    return res.status(400).json({ error: 'Сұрақ жазыңыз' });
  }
  if (!OPENAI_API_KEY) {
    return res.json({ fallback: true, reason: 'missing_api_key' });
  }

  try {
    const input = [
      {
        role: 'system',
        content: `Сен AI MATH платформасының қазақ тіліндегі математика көмекшісісің. Оқушының сыныбы: ${grade}-сынып. Есептер мен теңдеулерді қадам-қадаммен, түсінікті және нақты есептеулермен түсіндір, қорытынды жауапты бөлек көрсет. Бағалау балын немесе оқу деңгейін өзің ойдан шығарма.`
      },
      ...history
        .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .map(m => ({ role: m.role, content: m.content.slice(0, 1500) })),
      { role: 'user', content: message.slice(0, 2000) }
    ];

    const r = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${OPENAI_API_KEY}`
      },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        input
      })
    });

    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      return res.json({ fallback: true, error: data?.error?.message || 'AI API error' });
    }

    const replyText =
      typeof data.output_text === 'string' && data.output_text.trim()
        ? data.output_text.trim()
        : Array.isArray(data.output)
          ? data.output
              .flatMap(item => item.content || [])
              .map(part => part.text || '')
              .join('\n')
              .trim()
          : '';

    if (!replyText) {
      return res.json({ fallback: true, reason: 'empty_reply' });
    }

    res.json({ reply: replyText, model: OPENAI_MODEL });
  } catch (err) {
    res.json({ fallback: true, reason: 'network_error' });
  }
});

app.get('/api/classes', requireAuth, (req, res) => {
  if (req.user.role === 'teacher') {
    const rows = db.prepare(`
      SELECT c.id, c.name, c.grade, c.code,
             (SELECT COUNT(*) FROM class_members cm WHERE cm.class_id = c.id) AS students
      FROM classes c
      WHERE c.teacher_id = ?
      ORDER BY c.rowid DESC
    `).all(req.user.id);
    return res.json({ classes: rows });
  }

  const rows = db.prepare(`
    SELECT c.id, c.name, c.grade
    FROM class_members cm
    JOIN classes c ON c.id = cm.class_id
    WHERE cm.student_id = ?
  `).all(req.user.id);
  res.json({ classes: rows });
});

app.post('/api/classes', requireAuth, requireRole('teacher'), (req, res) => {
  const name = String(req.body?.name || '').trim();
  const grade = Number(req.body?.grade);
  if (!name) return res.status(400).json({ error: 'Сынып атауын жазыңыз' });
  if (!Number.isInteger(grade) || grade < 5 || grade > 11) {
    return res.status(400).json({ error: 'Сынып 5–11 аралығында болуы керек' });
  }

  const id = uid();
  const code = randCode();
  db.prepare('INSERT INTO classes (id, teacher_id, name, grade, code) VALUES (?, ?, ?, ?, ?)').run(
    id,
    req.user.id,
    name.slice(0, 60),
    grade,
    code
  );
  res.json({ id, name: name.slice(0, 60), grade, code });
});

app.post('/api/classes/:id/code', requireAuth, requireRole('teacher'), (req, res) => {
  const cls = db.prepare('SELECT id FROM classes WHERE id = ? AND teacher_id = ?').get(req.params.id, req.user.id);
  if (!cls) return res.status(404).json({ error: 'Сынып табылмады' });
  const code = randCode();
  db.prepare('UPDATE classes SET code = ? WHERE id = ?').run(code, cls.id);
  res.json({ code });
});

app.post('/api/join', requireAuth, requireRole('student'), (req, res) => {
  const code = String(req.body?.code || '').trim().toUpperCase();
  const cls = db.prepare('SELECT id, name, grade FROM classes WHERE code = ?').get(code);
  if (!cls) return res.status(404).json({ error: 'Код жарамсыз' });

  db.prepare('INSERT OR IGNORE INTO class_members (class_id, student_id) VALUES (?, ?)').run(cls.id, req.user.id);
  res.json({ class: cls });
});

app.get('/api/attempts', requireAuth, requireRole('student'), (req, res) => {
  const rows = db.prepare('SELECT * FROM attempts WHERE student_id = ? ORDER BY started_at DESC').all(req.user.id);
  res.json({ attempts: rows.map(formatAttempt) });
});

app.post('/api/attempts', requireAuth, requireRole('student'), (req, res) => {
  const existing = db.prepare(
    "SELECT * FROM attempts WHERE student_id = ? AND status = 'in_progress' ORDER BY started_at DESC LIMIT 1"
  ).get(req.user.id);
  if (existing) {
    return res.json({ attempt: formatAttempt(existing) });
  }

  const id = uid();
  const questions = buildQuestions();
  const startedAt = Date.now();
  db.prepare(`
    INSERT INTO attempts (id, student_id, status, questions_json, total, started_at)
    VALUES (?, ?, 'in_progress', ?, ?, ?)
  `).run(id, req.user.id, JSON.stringify(questions), questions.length, startedAt);

  const row = db.prepare('SELECT * FROM attempts WHERE id = ?').get(id);
  res.json({ attempt: formatAttempt(row) });
});

app.get('/api/attempts/:id', requireAuth, (req, res) => {
  const row = db.prepare('SELECT * FROM attempts WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Талпыныс табылмады' });

  if (req.user.role === 'student' && row.student_id !== req.user.id) {
    return res.status(403).json({ error: 'Рұқсат жоқ' });
  }
  if (req.user.role === 'teacher') {
    const allowed = db.prepare(`
      SELECT 1
      FROM class_members cm
      JOIN classes c ON c.id = cm.class_id
      WHERE cm.student_id = ? AND c.teacher_id = ?
      LIMIT 1
    `).get(row.student_id, req.user.id);
    if (!allowed) return res.status(403).json({ error: 'Бұл оқушы сіздің сыныбыңызда емес' });
  }

  res.json({ attempt: formatAttempt(row) });
});

app.put('/api/attempts/:id/answers', requireAuth, requireRole('student'), (req, res) => {
  const row = db.prepare('SELECT * FROM attempts WHERE id = ? AND student_id = ?').get(req.params.id, req.user.id);
  if (!row) return res.status(404).json({ error: 'Талпыныс табылмады' });
  if (row.status !== 'in_progress') return res.status(400).json({ error: 'Тест аяқталған' });

  const ops = Array.isArray(req.body?.ops) ? req.body.ops : [];
  const questions = JSON.parse(row.questions_json);

  const tx = db.transaction(() => {
    for (const op of ops) {
      if (!op || typeof op.opId !== 'string') continue;
      const already = db.prepare('SELECT 1 FROM applied_ops WHERE attempt_id = ? AND op_id = ?').get(row.id, op.opId);
      if (already) continue;

      const pos = Number(op.pos);
      const choice = op.choice === null ? null : Number(op.choice);
      if (Number.isInteger(pos) && pos >= 0 && pos < questions.length) {
        if (choice === null || (Number.isInteger(choice) && choice >= 0 && choice < 4)) {
          questions[pos].choice = choice;
        }
      }
      db.prepare('INSERT INTO applied_ops (attempt_id, op_id) VALUES (?, ?)').run(row.id, op.opId);
    }
    db.prepare('UPDATE attempts SET questions_json = ? WHERE id = ?').run(JSON.stringify(questions), row.id);
  });

  tx();
  res.json({ ok: true });
});

app.post('/api/attempts/:id/finish', requireAuth, requireRole('student'), (req, res) => {
  const row = db.prepare('SELECT * FROM attempts WHERE id = ? AND student_id = ?').get(req.params.id, req.user.id);
  if (!row) return res.status(404).json({ error: 'Талпыныс табылмады' });

  const questions = JSON.parse(row.questions_json);
  const total = questions.length;
  const correct = questions.filter(q => q.choice === q.correct).length;
  const percent = Math.round(((correct * 100) / total) * 10) / 10;
  const level = getLevel(percent);

  const skills = CAT_SHORT.map((name, topic) => {
    const items = questions.filter(q => q.topic === topic);
    return {
      topic,
      name,
      total: items.length,
      correct: items.filter(q => q.choice === q.correct).length
    };
  });

  const finishedAt = row.finished_at || Date.now();
  db.prepare(`
    UPDATE attempts
    SET status = 'completed', correct = ?, percent = ?, level = ?, skills_json = ?, finished_at = ?
    WHERE id = ?
  `).run(correct, percent, level, JSON.stringify(skills), finishedAt, row.id);

  const updated = db.prepare('SELECT * FROM attempts WHERE id = ?').get(row.id);
  res.json({ attempt: formatAttempt(updated) });
});

app.get('/api/teacher/classes/:id/report', requireAuth, requireRole('teacher'), (req, res) => {
  const cls = db.prepare('SELECT id, name, grade FROM classes WHERE id = ? AND teacher_id = ?').get(req.params.id, req.user.id);
  if (!cls) return res.status(404).json({ error: 'Сынып табылмады' });

  const members = db.prepare(`
    SELECT u.id, u.name, u.email
    FROM class_members cm
    JOIN users u ON u.id = cm.student_id
    WHERE cm.class_id = ?
    ORDER BY u.name ASC
  `).all(cls.id);

  const students = members.map(m => {
    const allAttempts = db.prepare(
      'SELECT * FROM attempts WHERE student_id = ? ORDER BY started_at DESC'
    ).all(m.id);
    const completedList = allAttempts.filter(a => a.status === 'completed');
    const lastCompleted = completedList[0] ? formatAttempt(completedList[0]) : null;
    const status = lastCompleted
      ? 'completed'
      : allAttempts.some(a => a.status === 'in_progress')
        ? 'in_progress'
        : 'not_started';

    return {
      id: m.id,
      name: m.name,
      email: m.email,
      status,
      attempts: allAttempts.map(a => ({ id: a.id, status: a.status, percent: a.percent })),
      last: lastCompleted
    };
  });

  const completedStudents = students.filter(s => s.last);
  const completedCount = completedStudents.length;
  const mean = completedCount
    ? completedStudents.reduce((sum, s) => sum + s.last.percent, 0) / completedCount
    : null;
  const share = members.length ? completedCount / members.length : null;

  res.json({
    class: cls,
    members: members.length,
    completed: completedCount,
    share,
    mean,
    students
  });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`AI MATH сервері іске қосылды: http://0.0.0.0:${PORT}`);
});
