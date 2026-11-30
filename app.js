const express = require('express');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const crypto = require('crypto');
const { Pool } = require('pg');
const path = require('path');

const app = express();
const port = 3000;

const pool = new Pool({
  user: process.env.PGUSER || 'postgres',
  host: process.env.PGHOST || 'localhost',
  database: process.env.PGDATABASE || 'RecordDB',
  password: process.env.PGPASSWORD || 'password',
  port: Number(process.env.PGPORT || 5432),
  connectionTimeoutMillis: 5000,
});

class RequestValidationError extends Error {}

app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
  },
}));
app.set('view engine', 'ejs');
app.use(express.static(path.join(__dirname, 'public')));

function requireAuth(req, res, next) {
  const accountId = req.session.user && req.session.user.account_id;
  if (!accountId) {
    return res.redirect('/signin');
  }

  pool.query(
    'SELECT account_id, username, is_admin, record_id FROM accounts WHERE account_id = $1',
    [accountId]
  ).then((result) => {
    if (result.rows.length === 0) {
      return req.session.destroy(() => res.redirect('/signin'));
    }

    req.session.user = result.rows[0];
    next();
  }).catch((error) => {
    console.error('Error validating signed-in account:', error);
    res.status(500).send('Unable to verify your account.');
  });
}

function requireAdmin(req, res, next) {
  if (!req.session.user.is_admin) {
    return res.status(403).send('Administrator access is required.');
  }
  next();
}

function recordValuesFrom(body) {
  return {
    name: typeof body.name === 'string' ? body.name.trim() : '',
    employee_id: typeof body.employee_id === 'string' ? body.employee_id.trim() : '',
    role: typeof body.role === 'string' ? body.role.trim() : '',
  };
}

function validateRecord(record) {
  if (!record.name || !record.employee_id) {
    return 'Name and Employee ID are required.';
  }
  if (record.name.length > 200 || record.employee_id.length > 100 || record.role.length > 200) {
    return 'Name, Employee ID, or Role exceeds the allowed length.';
  }
  return null;
}

function accountValuesFrom(body) {
  return {
    username: typeof body.username === 'string' ? body.username.trim().toLowerCase() : '',
    password: typeof body.password === 'string' ? body.password : '',
    is_admin: body.is_admin === 'on',
  };
}

function validateAccount(account, passwordRequired) {
  if (!/^[a-z0-9._-]{3,50}$/.test(account.username)) {
    return 'Username must be 3-50 characters and use only letters, numbers, dots, underscores, or hyphens.';
  }
  if (passwordRequired && account.password.length < 8) {
    return 'Password must be at least 8 characters.';
  }
  if (account.password && Buffer.byteLength(account.password, 'utf8') > 72) {
    return 'Password must be 72 bytes or fewer.';
  }
  return null;
}

async function withTransaction(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('Error rolling back database transaction:', rollbackError);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function ensureUniqueEmployeeId(client, employeeId, excludeRecordId) {
  const result = await client.query(
    `SELECT 1 FROM records
     WHERE LOWER(employee_id) = LOWER($1)
       AND ($2::integer IS NULL OR record_id <> $2)
     LIMIT 1`,
    [employeeId, excludeRecordId || null]
  );
  if (result.rows.length > 0) {
    throw new RequestValidationError('That Employee ID is already in use.');
  }
}

async function ensureUniqueUsername(client, username, excludeAccountId) {
  const result = await client.query(
    `SELECT 1 FROM accounts
     WHERE username = $1
       AND ($2::integer IS NULL OR account_id <> $2)
     LIMIT 1`,
    [username, excludeAccountId || null]
  );
  if (result.rows.length > 0) {
    throw new RequestValidationError('That username is already in use.');
  }
}

async function saveRecordAndAccount(client, record, account, passwordHash, isAdmin) {
  await ensureUniqueEmployeeId(client, record.employee_id, null);
  await ensureUniqueUsername(client, account.username, null);

  const insertedRecord = await client.query(
    'INSERT INTO records (name, employee_id, role) VALUES ($1, $2, $3) RETURNING record_id',
    [record.name, record.employee_id, record.role]
  );
  const insertedAccount = await client.query(
    `INSERT INTO accounts (username, password_hash, is_admin, record_id)
     VALUES ($1, $2, $3, $4)
     RETURNING account_id, username, is_admin, record_id`,
    [account.username, passwordHash, isAdmin, insertedRecord.rows[0].record_id]
  );
  return insertedAccount.rows[0];
}

async function renderSignupError(res, error, record, username) {
  let firstAdmin = false;
  try {
    const result = await pool.query('SELECT COUNT(*)::integer AS count FROM accounts');
    firstAdmin = result.rows[0].count === 0;
  } catch (setupError) {
    console.error('Error checking account setup after registration failure:', setupError);
  }
  const expectedError = error instanceof RequestValidationError;
  return res.status(expectedError ? 400 : 500).render('signup', {
    error: expectedError ? error.message : 'Unable to create the account. Check the database connection and try again.',
    firstAdmin,
    values: { ...record, username },
  });
}

function establishSession(req, account) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((error) => {
      if (error) {
        return reject(error);
      }
      req.session.user = account;
      req.session.save((saveError) => {
        if (saveError) {
          return reject(saveError);
        }
        resolve();
      });
    });
  });
}

app.get('/signup', async (req, res) => {
  try {
    const result = await pool.query('SELECT COUNT(*)::integer AS count FROM accounts');
    res.render('signup', {
      error: null,
      firstAdmin: result.rows[0].count === 0,
      values: { ...recordValuesFrom({}), username: '' },
    });
  } catch (error) {
    console.error('Error checking account setup:', error);
    res.status(500).send('Unable to open account registration.');
  }
});

app.post('/signup', async (req, res) => {
  const record = recordValuesFrom(req.body);
  const account = accountValuesFrom(req.body);
  let validationError = validateRecord(record) || validateAccount(account, true);

  if (validationError) {
    return renderSignupError(res, new RequestValidationError(validationError), record, account.username);
  }

  try {
    const passwordHash = await bcrypt.hash(account.password, 12);
    const savedAccount = await withTransaction(async (client) => {
      await client.query('LOCK TABLE accounts IN EXCLUSIVE MODE');
      const count = await client.query('SELECT COUNT(*)::integer AS count FROM accounts');
      const isFirstAccount = count.rows[0].count === 0;
      return saveRecordAndAccount(client, record, account, passwordHash, isFirstAccount);
    });

    await establishSession(req, savedAccount);
    res.redirect('/');
  } catch (error) {
    console.error('Error creating employee account:', error);
    await renderSignupError(res, error, record, account.username);
  }
});

app.get('/signin', (req, res) => {
  res.render('signin', {
    error: null,
    message: typeof req.query.message === 'string' ? req.query.message : null,
    username: '',
  });
});

app.post('/signin', async (req, res) => {
  const username = typeof req.body.username === 'string' ? req.body.username.trim().toLowerCase() : '';
  const password = typeof req.body.password === 'string' ? req.body.password : '';

  try {
    const result = await pool.query(
      'SELECT account_id, username, password_hash, is_admin, record_id FROM accounts WHERE username = $1',
      [username]
    );
    const account = result.rows[0];
    if (!account || !(await bcrypt.compare(password, account.password_hash))) {
      return res.status(401).render('signin', {
        error: 'Invalid username or password.',
        message: null,
        username,
      });
    }

    delete account.password_hash;
    await establishSession(req, account);
    res.redirect('/');
  } catch (error) {
    console.error('Error signing in:', error);
    res.status(500).render('signin', {
      error: 'Unable to sign in right now.',
      message: null,
      username,
    });
  }
});

app.post('/logout', (req, res) => {
  req.session.destroy((error) => {
    if (error) {
      console.error('Error signing out:', error);
      return res.status(500).send('Unable to sign out.');
    }
    res.clearCookie('connect.sid');
    res.redirect('/signin');
  });
});

app.get('/', requireAuth, async (req, res) => {
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const roleFilter = typeof req.query.role === 'string' ? req.query.role : '';

  try {
    if (req.session.user.is_admin) {
      const [recordsResult, rolesResult] = await Promise.all([
        pool.query(
          `SELECT record_id, name, employee_id, role, created_at
           FROM records
           WHERE ($1 = '' OR name ILIKE $2 OR employee_id ILIKE $2)
             AND ($3 = '' OR ($3 = '__blank__' AND role = '') OR role = $3)
           ORDER BY created_at DESC, record_id DESC`,
          [search, `%${search}%`, roleFilter]
        ),
        pool.query('SELECT DISTINCT role FROM records ORDER BY role'),
      ]);
      return res.render('index', {
        records: recordsResult.rows,
        roles: rolesResult.rows.map((row) => row.role),
        search,
        roleFilter,
        user: req.session.user,
      });
    }

    const result = await pool.query(
      'SELECT record_id, name, employee_id, role, created_at FROM records WHERE record_id = $1',
      [req.session.user.record_id]
    );
    res.render('index', {
      records: result.rows,
      roles: [],
      search: '',
      roleFilter: '',
      user: req.session.user,
    });
  } catch (error) {
    console.error('Error retrieving records:', error);
    res.status(500).send('Unable to retrieve records.');
  }
});

app.get('/create-record', requireAuth, requireAdmin, (req, res) => {
  res.render('create-record', {
    error: null,
    values: { ...recordValuesFrom({}), username: '', is_admin: false },
  });
});

app.post('/create-record', requireAuth, requireAdmin, async (req, res) => {
  const record = recordValuesFrom(req.body);
  const account = accountValuesFrom(req.body);
  const validationError = validateRecord(record) || validateAccount(account, true);

  if (validationError) {
    return res.status(400).render('create-record', {
      error: validationError,
      values: { ...record, username: account.username, is_admin: account.is_admin },
    });
  }

  try {
    const passwordHash = await bcrypt.hash(account.password, 12);
    await withTransaction(async (client) => {
      await client.query('LOCK TABLE accounts IN EXCLUSIVE MODE');
      await saveRecordAndAccount(client, record, account, passwordHash, account.is_admin);
    });
    res.redirect('/');
  } catch (error) {
    console.error('Error creating record and account:', error);
    const expectedError = error instanceof RequestValidationError;
    res.status(expectedError ? 400 : 500).render('create-record', {
      error: expectedError ? error.message : 'Unable to create the record and account.',
      values: { ...record, username: account.username, is_admin: account.is_admin },
    });
  }
});

async function getRecordWithAccount(recordId) {
  const result = await pool.query(
    `SELECT r.record_id, r.name, r.employee_id, r.role, r.created_at,
            a.account_id, a.username AS account_username, a.is_admin
     FROM records r
     LEFT JOIN accounts a ON a.record_id = r.record_id
     WHERE r.record_id = $1`,
    [recordId]
  );
  return result.rows[0];
}

app.get('/edit-record/:id', requireAuth, async (req, res) => {
  const recordId = Number(req.params.id);
  if (!Number.isSafeInteger(recordId) || recordId < 1) {
    return res.status(404).send('Record not found.');
  }

  try {
    const record = await getRecordWithAccount(recordId);
    if (!record) {
      return res.status(404).send('Record not found.');
    }
    if (!req.session.user.is_admin && Number(req.session.user.record_id) !== recordId) {
      return res.status(403).send('You can only edit your own employee record.');
    }
    res.render('edit-record', { error: null, record, user: req.session.user });
  } catch (error) {
    console.error('Error retrieving record for editing:', error);
    res.status(500).send('Unable to retrieve this record.');
  }
});

app.post('/edit-record/:id', requireAuth, async (req, res) => {
  const recordId = Number(req.params.id);
  if (!Number.isSafeInteger(recordId) || recordId < 1) {
    return res.status(404).send('Record not found.');
  }

  let recordForError;
  try {
    const existing = await getRecordWithAccount(recordId);
    if (!existing) {
      return res.status(404).send('Record not found.');
    }
    if (!req.session.user.is_admin && Number(req.session.user.record_id) !== recordId) {
      return res.status(403).send('You can only edit your own employee record.');
    }

    const record = {
      ...existing,
      ...recordValuesFrom(req.body),
    };
    recordForError = record;
    const account = accountValuesFrom(req.body);
    record.account_username = account.username;
    record.is_admin = account.is_admin;

    const validationError = validateRecord(record);
    if (validationError) {
      return res.status(400).render('edit-record', {
        error: validationError,
        record,
        user: req.session.user,
      });
    }

    if (req.session.user.is_admin) {
      const accountError = validateAccount(account, !existing.account_id);
      if (accountError) {
        return res.status(400).render('edit-record', {
          error: accountError,
          record,
          user: req.session.user,
        });
      }
    }

    const passwordHash = account.password ? await bcrypt.hash(account.password, 12) : null;
    await withTransaction(async (client) => {
      await client.query('LOCK TABLE accounts IN EXCLUSIVE MODE');
      await ensureUniqueEmployeeId(client, record.employee_id, recordId);
      await client.query(
        'UPDATE records SET name = $1, employee_id = $2, role = $3 WHERE record_id = $4',
        [record.name, record.employee_id, record.role, recordId]
      );

      if (!req.session.user.is_admin) {
        return;
      }

      const currentAccount = await client.query(
        'SELECT account_id, is_admin FROM accounts WHERE record_id = $1',
        [recordId]
      );

      if (currentAccount.rows.length > 0) {
        const accountId = currentAccount.rows[0].account_id;
        await ensureUniqueUsername(client, account.username, accountId);
        if (currentAccount.rows[0].is_admin && !account.is_admin) {
          const adminCount = await client.query('SELECT COUNT(*)::integer AS count FROM accounts WHERE is_admin = TRUE');
          if (adminCount.rows[0].count <= 1) {
            throw new RequestValidationError('You cannot remove the last administrator account.');
          }
        }
        await client.query(
          `UPDATE accounts
           SET username = $1,
               is_admin = $2,
               password_hash = COALESCE($3, password_hash)
           WHERE account_id = $4`,
          [account.username, account.is_admin, passwordHash, accountId]
        );
      } else {
        if (!passwordHash) {
          throw new RequestValidationError('A password is required when adding an account to this record.');
        }
        await ensureUniqueUsername(client, account.username, null);
        await client.query(
          `INSERT INTO accounts (username, password_hash, is_admin, record_id)
           VALUES ($1, $2, $3, $4)`,
          [account.username, passwordHash, account.is_admin, recordId]
        );
      }
    });
    res.redirect('/');
  } catch (error) {
    console.error('Error updating record:', error);
    const expectedError = error instanceof RequestValidationError;
    res.status(expectedError ? 400 : 500).render('edit-record', {
      error: expectedError ? error.message : 'Unable to update the record.',
      record: recordForError || existingRecordFallback(req.body, recordId),
      user: req.session.user,
    });
  }
});

function existingRecordFallback(body, recordId) {
  return {
    record_id: recordId,
    ...recordValuesFrom(body),
    account_id: null,
    account_username: typeof body.username === 'string' ? body.username.trim() : '',
    is_admin: body.is_admin === 'on',
  };
}

app.post('/delete-record/:id', requireAuth, requireAdmin, async (req, res) => {
  const recordId = Number(req.params.id);
  if (!Number.isSafeInteger(recordId) || recordId < 1) {
    return res.status(404).send('Record not found.');
  }

  try {
    const deleted = await withTransaction(async (client) => {
      await client.query('LOCK TABLE accounts IN EXCLUSIVE MODE');
      const target = await client.query(
        'SELECT account_id, is_admin FROM accounts WHERE record_id = $1',
        [recordId]
      );
      if (target.rows[0] && target.rows[0].is_admin) {
        const adminCount = await client.query('SELECT COUNT(*)::integer AS count FROM accounts WHERE is_admin = TRUE');
        if (adminCount.rows[0].count <= 1) {
          throw new RequestValidationError('You cannot delete the record for the last administrator.');
        }
      }
      const result = await client.query('DELETE FROM records WHERE record_id = $1', [recordId]);
      return result.rowCount > 0;
    });
    if (!deleted) {
      return res.status(404).send('Record not found.');
    }
    res.redirect('/');
  } catch (error) {
    console.error('Error deleting record:', error);
    if (error instanceof RequestValidationError) {
      return res.status(400).send(error.message);
    }
    res.status(500).send('Unable to delete the record.');
  }
});

async function startServer() {
  console.log(`Connecting to PostgreSQL at ${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || 5432}...`);
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS records (
        record_id SERIAL PRIMARY KEY,
        name VARCHAR(200) NOT NULL,
        employee_id VARCHAR(100) NOT NULL,
        role VARCHAR(200) NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS accounts (
        account_id SERIAL PRIMARY KEY,
        username VARCHAR(50) NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        is_admin BOOLEAN NOT NULL DEFAULT FALSE,
        record_id INTEGER NOT NULL UNIQUE REFERENCES records(record_id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    app.listen(port, () => {
      console.log(`Employee Records app running at http://localhost:${port}`);
    });
  } catch (error) {
    console.error('Unable to initialize the employee records database.');
    console.error(error.message);
    console.error('Check that PostgreSQL is running and that PGDATABASE, PGUSER, and PGPASSWORD are correct.');
    process.exit(1);
  }
}

startServer();
