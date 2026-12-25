import { randomBytes, randomInt } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import express, { type Request, type Response, type Router } from 'express';
import multer from 'multer';
import { DOMAINS, OWNER_ENV } from './config.ts';
import {
  checkDbHealth,
  cleanupExpiredAuth,
  queryAll,
  queryOne,
  runTransaction,
  runWrite,
  stmt,
} from './db.ts';
import {
  createApiQrisClient,
  decryptApiQrisCredentials,
  encryptApiQrisCredentials,
  isSmtpConfigured,
  sendMail,
  verifyApiQrisWebhookSignature,
} from './integrations.ts';
import {
  canPerformWithContext,
  isOwnerEnvConfigured,
  isVerifiedAbsoluteOwner,
  parsePermissionList,
  PERMISSION_CATALOG,
  requireAbsoluteOwner,
  requirePermission,
  resolveEffectivePermissions,
  sanitizeAdminPermissionLists,
} from './permissions.ts';
import {
  buildCmsAccount,
  createRateLimiter,
  createSession,
  destroySession,
  hashPassword,
  issueCsrfToken,
  readCmsSession,
  readStoreSession,
  requireCmsAuth,
  requireStoreAuth,
  sha256,
  verifyCsrf,
  verifyPassword,
} from './security.ts';
import {
  deleteStorageFile,
  MAX_IMAGE_BYTES,
  MAX_PRODUCT_FILE_BYTES,
  readStorageFile,
  resolveBucketPath,
  sanitizeOriginalName,
  saveOptimizedImage,
  saveProductFile,
  type StorageBucket,
} from './storage.ts';

function slugify(input: string, fallback = 'item'): string {
  return (
    String(input || '')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLocaleLowerCase('id')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 120) || fallback
  );
}

function parsePositiveInt(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function errorMessage(error: unknown, fallback = 'Permintaan gagal.'): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function isUniqueError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : '';
  return /UNIQUE constraint failed/i.test(msg);
}

const uploadImage = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES, files: 1 },
});

const uploadProductFiles = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PRODUCT_FILE_BYTES, files: 2 },
});

type CategoryRow = {
  id: number;
  name: string;
  slug: string;
  description: string;
  parent_id: number | null;
  icon_path: string | null;
};

type ProductRow = {
  id: number;
  name: string;
  slug: string;
  sku: string;
  description: string;
  price: number;
  type: string;
  format_label: string;
  file_key: string | null;
  file_name: string | null;
  file_size: string;
  cover_key: string | null;
  cover_name: string | null;
  edition: string;
  license_label: string;
  category_id: number;
  category_name: string;
  category_slug: string;
  subcategory_id: number;
  subcategory_name: string;
  subcategory_slug: string;
  views_count: number;
  sold_count: number;
  created_at: string;
  updated_at: string;
};

type PromotionRow = {
  id: number;
  name: string;
  type: string;
  code: string | null;
  discount_type: 'PERCENT' | 'FIXED';
  discount_value: number;
  min_order_amount: number;
  max_discount: number | null;
  starts_at: string | null;
  ends_at: string | null;
  usage_limit: number | null;
  used_count: number;
  is_active: number;
};

function mapCategoryTree(rows: CategoryRow[]) {
  const roots = rows.filter((r) => r.parent_id === null);
  const byParent = new Map<number, CategoryRow[]>();
  for (const row of rows) {
    if (row.parent_id === null) continue;
    const list = byParent.get(row.parent_id) || [];
    list.push(row);
    byParent.set(row.parent_id, list);
  }
  return roots.map((root) => ({
    id: root.id,
    name: root.name,
    slug: root.slug,
    description: root.description,
    parentId: null,
    iconUrl: root.icon_path ? `/media/categories/${root.icon_path}` : null,
    children: (byParent.get(root.id) || []).map((child) => ({
      id: child.id,
      name: child.name,
      slug: child.slug,
      description: child.description,
      parentId: child.parent_id,
      iconUrl: child.icon_path ? `/media/categories/${child.icon_path}` : null,
    })),
  }));
}

function computeDiscount(price: number, promo: PromotionRow): number {
  const raw =
    promo.discount_type === 'PERCENT'
      ? Math.floor((price * promo.discount_value) / 100)
      : promo.discount_value;
  const capped = promo.max_discount ? Math.min(raw, promo.max_discount) : raw;
  return Math.max(0, Math.min(price, capped));
}

function getActiveGlobalPromotions(): PromotionRow[] {
  const nowIso = new Date().toISOString();
  return queryAll<PromotionRow>(
    `SELECT * FROM promotions
     WHERE type = 'GLOBAL_DISCOUNT' AND is_active = 1
       AND (starts_at IS NULL OR starts_at <= ?)
       AND (ends_at IS NULL OR ends_at >= ?)
       AND (usage_limit IS NULL OR used_count < usage_limit)`,
    nowIso,
    nowIso,
  );
}

function attachPromotionPreview(row: ProductRow, promos: PromotionRow[]) {
  let best: {
    discountedPrice: number;
    discountAmount: number;
    discountType: 'PERCENT' | 'FIXED';
    discountValue: number;
  } | null = null;
  for (const promo of promos) {
    if (row.price < promo.min_order_amount) continue;
    const discountAmount = computeDiscount(row.price, promo);
    if (discountAmount <= 0) continue;
    if (!best || discountAmount > best.discountAmount) {
      best = {
        discountedPrice: row.price - discountAmount,
        discountAmount,
        discountType: promo.discount_type,
        discountValue: promo.discount_type === 'PERCENT' ? promo.discount_value : discountAmount,
      };
    }
  }
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    sku: row.sku,
    description: row.description,
    price: row.price,
    type: row.type,
    formatLabel: row.format_label,
    fileName: row.file_name,
    fileSize: row.file_size,
    coverName: row.cover_name,
    coverUrl: row.cover_key ? `/media/products/covers/${row.cover_key}` : null,
    edition: row.edition,
    licenseLabel: row.license_label,
    categoryId: row.category_id,
    categoryName: row.category_name,
    categorySlug: row.category_slug,
    subcategoryId: row.subcategory_id,
    subcategoryName: row.subcategory_name,
    subcategorySlug: row.subcategory_slug,
    soldCount: row.sold_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    promotionPreview: best,
  };
}

const PRODUCT_SELECT_SQL = `
  SELECT
    p.*,
    c.name AS category_name, c.slug AS category_slug,
    s.name AS subcategory_name, s.slug AS subcategory_slug
  FROM products p
  JOIN categories c ON c.id = p.category_id
  JOIN categories s ON s.id = p.subcategory_id
`;

// Shared live snapshot used by BOTH /api/v1/store/* and storefront SSR SEO/sitemap/llms
export function getPublicCatalogSnapshot() {
  try {
    const categoryRows = queryAll<CategoryRow>('SELECT * FROM categories ORDER BY name ASC');
    const categories = mapCategoryTree(categoryRows);
    const productRows = queryAll<ProductRow>(
      `${PRODUCT_SELECT_SQL} WHERE p.is_active = 1 ORDER BY p.updated_at DESC, p.id DESC`,
    );
    const promos = getActiveGlobalPromotions();
    const products = productRows.map((row) => attachPromotionPreview(row, promos));
    return { categories, products };
  } catch {
    return { categories: [], products: [] };
  }
}

function getOrderWithItems(orderId: number) {
  const order = queryOne<Record<string, unknown>>(
    'SELECT * FROM store_orders WHERE id = ?',
    orderId,
  );
  if (!order) return null;
  const isPaid = String(order.payment_status || '').toUpperCase() === 'PAID';
  const rawItems = queryAll<Record<string, unknown>>(
    `SELECT oi.product_id AS productId, oi.product_name AS productName, oi.sku, oi.product_type AS productType,
            oi.unit_price AS unitPrice, oi.quantity, oi.line_total AS lineTotal,
            p.file_name AS fileName, p.file_key AS fileKey
     FROM store_order_items oi
     LEFT JOIN products p ON p.id = oi.product_id
     WHERE oi.order_id = ?
     ORDER BY oi.id ASC`,
    orderId,
  );
  const items = rawItems.map(({ fileKey, fileName, ...rest }) => ({
    ...rest,
    fileName: isPaid && fileKey ? (fileName ?? null) : null,
    hasDownload: Boolean(isPaid && fileKey),
  }));
  return {
    orderNumber: order.order_number,
    subtotal: order.subtotal,
    discountTotal: order.discount_total,
    total: order.total,
    promotionName: order.promotion_name,
    promotionCode: order.promotion_code,
    status: order.status,
    paymentMethod: order.payment_method,
    paymentStatus: order.payment_status,
    apiQrisInvoiceId: order.apiqris_invoice_id,
    apiQrisQrString: order.apiqris_qr_string,
    apiQrisQrImageUrl: order.apiqris_qr_image_url,
    apiQrisUniqueCode: order.apiqris_unique_code,
    apiQrisTotalAmount: order.apiqris_total_amount,
    paymentExpiresAt: order.payment_expires_at,
    paidAt: order.paid_at,
    createdAt: order.created_at,
    items,
  };
}

export function createApiRouter(): Router {
  const router = express.Router();
  const authLimiter = createRateLimiter(30, 60_000);
  const apiLimiter = createRateLimiter(300, 60_000);

  router.use(apiLimiter);

  // Health checks
  router.get('/health/live', (_req, res) => {
    res.json({ status: 'ok', service: 'diginala-api' });
  });
  router.get('/health/ready', (_req, res) => {
    try {
      const ok = checkDbHealth();
      res.status(ok ? 200 : 503).json({ status: ok ? 'ready' : 'not_ready', database: 'sqlite-wal' });
    } catch {
      res.status(503).json({ status: 'not_ready' });
    }
  });

  // Centralized public media serving from root storage/ with strict confinement
  const mediaBuckets: Array<{ route: string; bucket: StorageBucket; private?: boolean }> = [
    { route: '/media/avatars/:filename', bucket: 'avatars', private: true },
    { route: '/media/categories/:filename', bucket: 'categories' },
    { route: '/media/sliders/:filename', bucket: 'sliders' },
    { route: '/media/products/covers/:filename', bucket: 'products/covers' },
  ];
  for (const entry of mediaBuckets) {
    router.get(entry.route, async (req: Request, res: Response) => {
      if (entry.private && !readCmsSession(req)) {
        res.status(401).json({ error: 'Sesi tidak valid.' });
        return;
      }
      const filename = String(req.params.filename || '');
      const file = await readStorageFile(entry.bucket, filename);
      if (!file) {
        res.status(404).json({ error: 'Berkas tidak ditemukan.' });
        return;
      }
      res.setHeader('Content-Type', file.mime);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', entry.private ? 'private, max-age=86400' : 'public, max-age=31536000, immutable');
      if (file.mime === 'image/svg+xml') {
        res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'none'; object-src 'none'");
      }
      res.send(file.data);
    });
  }

  // APIQris webhook (HMAC verified against raw body, no CSRF)
  router.post('/api/payment-gateway/apiqris/webhook', async (req: Request, res: Response) => {
    const rawBody = req.rawBody;
    if (!rawBody) {
      res.status(400).json({ error: 'Body webhook tidak tersedia.' });
      return;
    }
    const integration = queryOne<{ credentials_ciphertext: string }>(
      `SELECT credentials_ciphertext FROM payment_integrations WHERE provider = 'APIQRIS' LIMIT 1`,
    );
    if (!integration) {
      res.status(503).json({ error: 'Integrasi APIQris belum dikonfigurasi.' });
      return;
    }
    let creds;
    try {
      creds = decryptApiQrisCredentials(integration.credentials_ciphertext);
    } catch (error) {
      res.status(500).json({ error: errorMessage(error, 'Kredensial APIQris tidak dapat didekripsi.') });
      return;
    }
    const sig = typeof req.headers['x-apiqris-signature'] === 'string'
      ? req.headers['x-apiqris-signature']
      : undefined;
    if (!verifyApiQrisWebhookSignature(rawBody, sig, creds.webhookSecret)) {
      res.status(401).json({ error: 'Tanda tangan webhook tidak valid.' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const event = String(body.event || '').toLowerCase();
    if (event === 'ping') {
      res.json({ received: true });
      return;
    }
    const data =
      body.data && typeof body.data === 'object' && !Array.isArray(body.data)
        ? (body.data as Record<string, unknown>)
        : body;
    const orderNumber = String(data.order_id || body.order_id || '').trim();
    const eventStatus =
      event === 'invoice.paid'
        ? 'PAID'
        : event === 'invoice.expired'
          ? 'EXPIRED'
          : event === 'invoice.cancelled'
            ? 'CANCELLED'
            : '';
    const status = String(data.status || body.status || eventStatus || '').toUpperCase();
    const webhookTotalRaw = data.total_amount ?? body.total_amount;
    const webhookTotal = webhookTotalRaw !== undefined && webhookTotalRaw !== null ? Number(webhookTotalRaw) : null;

    if (orderNumber && ['PAID', 'EXPIRED', 'CANCELLED'].includes(status)) {
      const order = queryOne<{
        id: number;
        payment_status: string;
        promotion_code: string | null;
        apiqris_total_amount: number | null;
        total: number;
      }>(
        `SELECT id, payment_status, promotion_code, apiqris_total_amount, total FROM store_orders WHERE order_number = ? LIMIT 1`,
        orderNumber,
      );
      if (order) {
        // Idempotency & monotonicity: never downgrade a PAID order
        if (order.payment_status === 'PAID') {
          res.json({ received: true, alreadyPaid: true });
          return;
        }
        // Guard against underpayment / mismatched amount on PAID callbacks
        if (status === 'PAID' && webhookTotal !== null && Number.isFinite(webhookTotal)) {
          const expectedAmount = order.apiqris_total_amount ?? order.total;
          if (Math.round(webhookTotal) !== Math.round(expectedAmount)) {
            res.status(400).json({ error: 'Nominal pembayaran webhook tidak sesuai dengan tagihan.' });
            return;
          }
        }
        await runTransaction(() => {
          const orderStatus = status === 'PAID' ? 'COMPLETED' : status;
          const result = stmt(
            `UPDATE store_orders
             SET status = ?, payment_status = ?, paid_at = COALESCE(?, paid_at), updated_at = datetime('now')
             WHERE id = ? AND payment_status = 'PENDING'`,
          ).run(orderStatus, status, status === 'PAID' ? new Date().toISOString() : null, order.id);
          if (Number(result.changes) > 0) {
            if (status === 'PAID') {
              const items = queryAll<{ product_id: number; quantity: number }>(
                'SELECT product_id, quantity FROM store_order_items WHERE order_id = ?',
                order.id,
              );
              for (const item of items) {
                stmt('UPDATE products SET sold_count = sold_count + ? WHERE id = ?').run(
                  item.quantity,
                  item.product_id,
                );
              }
            } else if ((status === 'EXPIRED' || status === 'CANCELLED') && order.promotion_code) {
              stmt('UPDATE promotions SET used_count = MAX(0, used_count - 1) WHERE upper(code) = ?').run(
                order.promotion_code.toUpperCase(),
              );
            }
          }
        });
      }
    }
    res.json({ received: true });
  });

  // =========================================================================
  // CMS MICROSERVICE ROUTES (/api/v1/cms/*)
  // =========================================================================
  const cms = express.Router();
  cms.use((_req, res, next) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  cms.get('/auth/csrf', (_req, res) => {
    res.json({ csrfToken: issueCsrfToken(res, 'CMS') });
  });

  cms.get('/auth/owner-status', (_req, res) => {
    res.json({
      ownerConfigured: isOwnerEnvConfigured(),
    });
  });

  cms.post('/auth/login', authLimiter, verifyCsrf('CMS'), async (req: Request, res: Response) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const user = queryOne<{
      id: number;
      name: string;
      email: string;
      role: 'OWNER' | 'ADMIN';
      owner_key: string | null;
      is_active: number;
      allow_permissions: string;
      deny_permissions: string;
      policy_version: number;
      password_hash: string;
      avatar_url: string | null;
    }>('SELECT * FROM users WHERE lower(email) = lower(?)', email);
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      res.status(401).json({ error: 'Email atau sandi tidak valid.' });
      return;
    }
    if (user.is_active !== 1) {
      res.status(403).json({ error: 'Akun Anda sedang dinonaktifkan.' });
      return;
    }
    // Absolute Owner rule: login as OWNER ONLY succeeds when matching env variables
    if (
      user.role === 'OWNER' &&
      !isVerifiedAbsoluteOwner({
        email: user.email,
        role: user.role,
        ownerKey: user.owner_key,
        isActive: user.is_active === 1,
      })
    ) {
      res.status(403).json({
        error: 'Akun Owner hanya aktif jika OWNER_EMAIL dan OWNER_PASSWORD dikonfigurasi di .env.',
      });
      return;
    }
    cleanupExpiredAuth();
    createSession(res, 'CMS', user.id, user.role, Number(user.policy_version) || 1);
    res.json({
      authenticated: true,
      account: buildCmsAccount(user),
    });
  });

  cms.post('/auth/logout', verifyCsrf('CMS'), (req, res) => {
    destroySession(req, res, 'CMS');
    res.json({ authenticated: false });
  });

  // All following CMS routes require authenticated CMS session + CSRF on mutations
  cms.use(requireCmsAuth, verifyCsrf('CMS'));

  cms.get('/accounts', requirePermission('account:read:self'), (req, res) => {
    res.json({ account: req.cmsAccount });
  });

  cms.patch('/accounts', requirePermission('account:update:self'), async (req, res) => {
    const name = String(req.body?.name || '').trim();
    const rawUsername = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const removeAvatar = req.body?.removeAvatar === true;
    if (!name || name.length > 100) {
      res.status(400).json({ error: 'Nama tidak valid.' });
      return;
    }
    const isOwner = req.cmsAccount!.role === 'OWNER';
    if (isOwner && (rawUsername || password)) {
      res.status(403).json({
        error: 'Email dan kata sandi Owner hanya dapat diubah melalui variabel environment (.env).',
      });
      return;
    }
    if (rawUsername && !/^[a-z0-9._-]+$/.test(rawUsername)) {
      res.status(400).json({ error: 'Username hanya boleh berisi huruf, angka, titik, garis bawah, dan tanda hubung.' });
      return;
    }
    if (password && password.length < 8) {
      res.status(400).json({ error: 'Sandi minimal 8 karakter.' });
      return;
    }
    const nextEmail = isOwner
      ? req.cmsAccount!.email
      : rawUsername
        ? `${rawUsername}@diginala.com`
        : req.cmsAccount!.email;
    const conflict = nextEmail !== req.cmsAccount!.email
      ? queryOne<{ id: number }>('SELECT id FROM users WHERE lower(email) = lower(?) AND id != ?', nextEmail, req.cmsAccount!.id)
      : undefined;
    if (conflict) {
      res.status(409).json({ error: 'Username sudah digunakan akun lain.' });
      return;
    }
    const nextHash = !isOwner && password ? await hashPassword(password) : null;
    const oldAvatar = removeAvatar ? req.cmsAccount!.avatarUrl : null;
    let nextPolicyVersion = req.cmsAccount!.policyVersion;
    await runTransaction(() => {
      const updates: string[] = ['name = ?', 'email = ?', "updated_at = datetime('now')"];
      const params: Array<string | number | null> = [name, nextEmail];
      if (nextHash) {
        nextPolicyVersion += 1;
        updates.push('password_hash = ?', 'policy_version = ?');
        params.push(nextHash, nextPolicyVersion);
      }
      if (removeAvatar) {
        updates.push('avatar_url = NULL');
      }
      params.push(req.cmsAccount!.id);
      stmt(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...params);
      if (nextHash) {
        // Invalidate all prior sessions on password change
        stmt(`DELETE FROM sessions WHERE scope = 'CMS' AND subject_id = ?`).run(req.cmsAccount!.id);
      }
    });
    if (nextHash) {
      createSession(res, 'CMS', req.cmsAccount!.id, req.cmsAccount!.role, nextPolicyVersion);
    }
    if (oldAvatar) await deleteStorageFile('avatars', oldAvatar);
    res.json({
      account: {
        ...req.cmsAccount!,
        name,
        email: nextEmail,
        policyVersion: nextPolicyVersion,
        avatarUrl: removeAvatar ? null : req.cmsAccount!.avatarUrl,
      },
    });
  });

  cms.put('/accounts/avatar', requirePermission('account:avatar:self'), uploadImage.single('avatar'), async (req, res) => {
    if (!req.file) {
      res.status(400).json({ error: 'Pilih berkas gambar.' });
      return;
    }
    try {
      const saved = await saveOptimizedImage('avatars', req.file.buffer, 'avatar', req.file.mimetype);
      const oldAvatar = req.cmsAccount!.avatarUrl;
      await runWrite(() => {
        stmt(`UPDATE users SET avatar_url = ?, updated_at = datetime('now') WHERE id = ?`)
          .run(saved.url, req.cmsAccount!.id);
      });
      await deleteStorageFile('avatars', oldAvatar);
      res.json({ avatarUrl: saved.url });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });

  // Dashboard metrics (period-aware live SQLite aggregations)
  cms.get('/dashboard', requirePermission('dashboard:read:all'), (req, res) => {
    const periodParam = String(req.query.period || 'today');
    const now = new Date();
    const toDateStr = (d: Date) => d.toISOString().slice(0, 10);
    const parseIsoDay = (raw: unknown): Date | null => {
      const s = String(raw || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
      const d = new Date(`${s}T00:00:00Z`);
      return Number.isNaN(d.getTime()) ? null : d;
    };

    let startDay: Date;
    let endDay: Date;
    let bucketLabel = 'harian';

    if (periodParam === 'week') {
      endDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      startDay = new Date(endDay.getTime() - 6 * 86_400_000);
      bucketLabel = 'harian';
    } else if (periodParam === 'month') {
      endDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      startDay = new Date(endDay.getTime() - 29 * 86_400_000);
      bucketLabel = 'harian';
    } else if (periodParam === 'custom') {
      const s = parseIsoDay(req.query.start);
      const e = parseIsoDay(req.query.end);
      endDay = e ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      startDay = s && s.getTime() <= endDay.getTime() ? s : endDay;
      bucketLabel = 'kustom';
    } else {
      endDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      startDay = endDay;
      bucketLabel = 'harian';
    }

    const spanDays = Math.max(1, Math.min(90, Math.floor((endDay.getTime() - startDay.getTime()) / 86_400_000) + 1));
    const prevEndDay = new Date(startDay.getTime() - 86_400_000);
    const prevStartDay = new Date(prevEndDay.getTime() - (spanDays - 1) * 86_400_000);

    const startIso = `${toDateStr(startDay)} 00:00:00`;
    const endIso = `${toDateStr(endDay)} 23:59:59`;
    const prevStartIso = `${toDateStr(prevStartDay)} 00:00:00`;
    const prevEndIso = `${toDateStr(prevEndDay)} 23:59:59`;

    const currTotals = queryOne<{
      totalOrders: number;
      paidOrders: number;
      pendingOrders: number;
      expiredOrders: number;
      cancelledOrders: number;
      revenue: number;
    }>(`
      SELECT
        COUNT(*) AS totalOrders,
        COALESCE(SUM(CASE WHEN payment_status = 'PAID' THEN 1 ELSE 0 END), 0) AS paidOrders,
        COALESCE(SUM(CASE WHEN payment_status = 'PENDING' AND status != 'EXPIRED' AND status != 'CANCELLED' THEN 1 ELSE 0 END), 0) AS pendingOrders,
        COALESCE(SUM(CASE WHEN status = 'EXPIRED' OR payment_status = 'EXPIRED' THEN 1 ELSE 0 END), 0) AS expiredOrders,
        COALESCE(SUM(CASE WHEN status = 'CANCELLED' OR payment_status = 'CANCELLED' THEN 1 ELSE 0 END), 0) AS cancelledOrders,
        COALESCE(SUM(CASE WHEN payment_status = 'PAID' THEN total ELSE 0 END), 0) AS revenue
      FROM store_orders
      WHERE created_at BETWEEN ? AND ?
    `, startIso, endIso);

    const prevTotals = queryOne<{ totalOrders: number; paidOrders: number }>(`
      SELECT
        COUNT(*) AS totalOrders,
        COALESCE(SUM(CASE WHEN payment_status = 'PAID' THEN 1 ELSE 0 END), 0) AS paidOrders
      FROM store_orders
      WHERE created_at BETWEEN ? AND ?
    `, prevStartIso, prevEndIso);

    const currDaily = queryAll<{ day: string; total: number }>(`
      SELECT substr(created_at, 1, 10) AS day, COALESCE(SUM(total), 0) AS total
      FROM store_orders
      WHERE payment_status = 'PAID' AND created_at BETWEEN ? AND ?
      GROUP BY substr(created_at, 1, 10)
    `, startIso, endIso);
    const prevDaily = queryAll<{ day: string; total: number }>(`
      SELECT substr(created_at, 1, 10) AS day, COALESCE(SUM(total), 0) AS total
      FROM store_orders
      WHERE payment_status = 'PAID' AND created_at BETWEEN ? AND ?
      GROUP BY substr(created_at, 1, 10)
    `, prevStartIso, prevEndIso);

    const currMap = new Map(currDaily.map((r) => [r.day, Number(r.total)]));
    const prevMap = new Map(prevDaily.map((r) => [r.day, Number(r.total)]));
    const revenueByPeriod: Array<{ day: string; current: number; previous: number }> = [];
    for (let i = 0; i < spanDays; i++) {
      const cDay = toDateStr(new Date(startDay.getTime() + i * 86_400_000));
      const pDay = toDateStr(new Date(prevStartDay.getTime() + i * 86_400_000));
      revenueByPeriod.push({
        day: cDay.slice(5),
        current: currMap.get(cDay) ?? 0,
        previous: prevMap.get(pDay) ?? 0,
      });
    }

    const palette = ['bg-brand', 'bg-emerald-600', 'bg-amber-500', 'bg-slate-400', 'bg-sky-600'];
    const catRows = queryAll<{ label: string; value: number }>(`
      SELECT COALESCE(c.name, 'Lainnya') AS label, COALESCE(SUM(oi.line_total), 0) AS value
      FROM store_order_items oi
      JOIN store_orders o ON o.id = oi.order_id
      LEFT JOIN products p ON p.id = oi.product_id
      LEFT JOIN categories c ON c.id = p.category_id
      WHERE o.payment_status = 'PAID' AND o.created_at BETWEEN ? AND ?
      GROUP BY COALESCE(c.name, 'Lainnya')
      ORDER BY value DESC
      LIMIT 5
    `, startIso, endIso);

    const newCustomers = Number(
      queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM customers WHERE created_at BETWEEN ? AND ?', startIso, endIso)?.c ?? 0,
    );
    const totalCustomers = Number(queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM customers')?.c ?? 0);
    const totalProducts = Number(queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM products')?.c ?? 0);
    const openChats = Number(queryOne<{ c: number }>(`SELECT COUNT(*) AS c FROM conversations WHERE status = 'OPEN'`)?.c ?? 0);

    res.json({
      dateLabel: spanDays === 1 ? toDateStr(startDay) : `${toDateStr(startDay)}–${toDateStr(endDay)}`,
      bucketLabel,
      revenueByPeriod,
      totalOrders: Number(currTotals?.totalOrders ?? 0),
      paidOrders: Number(currTotals?.paidOrders ?? 0),
      pendingOrders: Number(currTotals?.pendingOrders ?? 0),
      expiredOrders: Number(currTotals?.expiredOrders ?? 0),
      cancelledOrders: Number(currTotals?.cancelledOrders ?? 0),
      revenue: Number(currTotals?.revenue ?? 0),
      previousTotalOrders: Number(prevTotals?.totalOrders ?? 0),
      previousPaidOrders: Number(prevTotals?.paidOrders ?? 0),
      newCustomers,
      customers: totalCustomers,
      products: totalProducts,
      openChats,
      categoryRevenue: catRows.map((row, idx) => ({
        label: row.label,
        value: Number(row.value),
        color: palette[idx % palette.length],
      })),
    });
  });

  // Categories CRUD (polymorphic permission; read allowed by default for Produk dropdown)
  cms.get('/categories', requirePermission('categories:read:all'), (_req, res) => {
    const rows = queryAll<CategoryRow>('SELECT * FROM categories ORDER BY name ASC');
    res.json({ categories: mapCategoryTree(rows) });
  });

  cms.post('/categories', requirePermission('categories:create:all'), async (req, res) => {
    try {
      const name = String(req.body?.name || '').trim();
      const slug = slugify(String(req.body?.slug || name), 'kategori');
      const description = String(req.body?.description || '').trim();
      const parentId = req.body?.parentId ? parsePositiveInt(req.body.parentId) : null;
      if (!name) {
        res.status(400).json({ error: 'Nama kategori wajib diisi.' });
        return;
      }
      let iconPath: string | null = null;
      const iconFile = req.body?.iconFile as { data?: string; type?: string } | undefined;
      if (iconFile?.data) {
        const rawBase64 = iconFile.data.replace(/^data:[^;]+;base64,/, '');
        const buf = Buffer.from(rawBase64, 'base64');
        const saved = await saveOptimizedImage('categories', buf, 'category', iconFile.type);
        iconPath = saved.key;
      }
      const id = await runWrite(() => {
        const resInsert = stmt(
          `INSERT INTO categories (name, slug, normalized_name, description, parent_id, parent_key, icon_path)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(name, slug, name.toLocaleLowerCase('id'), description, parentId, parentId ? String(parentId) : 'root', iconPath);
        return Number(resInsert.lastInsertRowid);
      });
      res.status(201).json({ id, name, slug, parentId, iconUrl: iconPath ? `/media/categories/${iconPath}` : null });
    } catch (error) {
      res.status(isUniqueError(error) ? 409 : 400).json({ error: isUniqueError(error) ? 'Nama atau slug kategori sudah digunakan.' : errorMessage(error) });
    }
  });

  cms.patch('/categories/:id', requirePermission('categories:update:all'), async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID kategori tidak valid.' });
      return;
    }
    const current = queryOne<CategoryRow>('SELECT * FROM categories WHERE id = ?', id);
    if (!current) {
      res.status(404).json({ error: 'Kategori tidak ditemukan.' });
      return;
    }
    try {
      const name = String(req.body?.name ?? current.name).trim();
      const slug = slugify(String(req.body?.slug ?? current.slug), 'kategori');
      const description = String(req.body?.description ?? current.description).trim();
      const parentId = req.body?.parentId === undefined
        ? current.parent_id
        : req.body.parentId ? parsePositiveInt(req.body.parentId) : null;
      let iconPath = current.icon_path;
      const iconFile = req.body?.iconFile as { data?: string; type?: string } | undefined;
      if (iconFile?.data) {
        const buf = Buffer.from(iconFile.data.replace(/^data:[^;]+;base64,/, ''), 'base64');
        const saved = await saveOptimizedImage('categories', buf, 'category', iconFile.type);
        await deleteStorageFile('categories', current.icon_path);
        iconPath = saved.key;
      }
      await runWrite(() => {
        stmt(
          `UPDATE categories SET name = ?, slug = ?, normalized_name = ?, description = ?, parent_id = ?, parent_key = ?, icon_path = ? WHERE id = ?`,
        ).run(name, slug, name.toLocaleLowerCase('id'), description, parentId, parentId ? String(parentId) : 'root', iconPath, id);
      });
      res.json({ id, name, slug, parentId, iconUrl: iconPath ? `/media/categories/${iconPath}` : null });
    } catch (error) {
      res.status(isUniqueError(error) ? 409 : 400).json({ error: errorMessage(error) });
    }
  });

  cms.delete('/categories/:id', requirePermission('categories:delete:all'), async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID kategori tidak valid.' });
      return;
    }
    const current = queryOne<CategoryRow>('SELECT * FROM categories WHERE id = ?', id);
    if (!current) {
      res.status(404).json({ error: 'Kategori tidak ditemukan.' });
      return;
    }
    try {
      await runWrite(() => {
        stmt('DELETE FROM categories WHERE id = ?').run(id);
      });
      await deleteStorageFile('categories', current.icon_path);
      res.json({ deleted: true });
    } catch {
      res.status(409).json({ error: 'Kategori masih digunakan oleh produk atau subkategori.' });
    }
  });

  // Products CRUD + Smart Cover Resize + Digital File Storage
  cms.get('/products', requirePermission('products:read:all'), (_req, res) => {
    const rows = queryAll<ProductRow>(`${PRODUCT_SELECT_SQL} ORDER BY p.updated_at DESC, p.id DESC`);
    res.json({
      products: rows.map((row) => ({
        id: row.id,
        name: row.name,
        slug: row.slug,
        sku: row.sku,
        description: row.description,
        price: row.price,
        type: row.type,
        fileName: row.file_name,
        fileSize: row.file_size,
        coverName: row.cover_name,
        coverUrl: row.cover_key ? `/media/products/covers/${row.cover_key}` : null,
        categoryId: row.category_id,
        categoryName: row.category_name,
        categorySlug: row.category_slug,
        subcategoryId: row.subcategory_id,
        subcategoryName: row.subcategory_name,
        subcategorySlug: row.subcategory_slug,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
    });
  });

  cms.post(
    '/products',
    requirePermission('products:create:all'),
    uploadProductFiles.fields([{ name: 'file', maxCount: 1 }, { name: 'cover', maxCount: 1 }]),
    async (req: Request, res: Response) => {
      try {
        const meta = typeof req.body?.product === 'string' ? JSON.parse(req.body.product) : req.body;
        const name = String(meta?.name || '').trim();
        const slug = slugify(String(meta?.slug || name), 'produk');
        const sku = String(meta?.sku || `SKU-${Date.now().toString(36).toUpperCase()}`).trim();
        const description = String(meta?.description || '').trim();
        const price = Math.max(0, Math.round(Number(meta?.price) || 0));
        const categoryId = parsePositiveInt(meta?.categoryId);
        const subcategoryId = parsePositiveInt(meta?.subcategoryId) ?? categoryId;
        if (!name || !categoryId || !subcategoryId) {
          res.status(400).json({ error: 'Nama produk, kategori, dan subkategori wajib diisi.' });
          return;
        }
        const files = req.files as Record<string, Express.Multer.File[]> | undefined;
        const productFile = files?.file?.[0];
        const coverFile = files?.cover?.[0];
        if (!productFile || !coverFile) {
          res.status(400).json({ error: 'Berkas produk dan foto sampul wajib diunggah.' });
          return;
        }
        const savedFile = await saveProductFile(productFile.buffer, productFile.originalname);
        const savedCover = await saveOptimizedImage('products/covers', coverFile.buffer, 'product_cover', coverFile.mimetype);

        const id = await runWrite(() => {
          const result = stmt(
            `INSERT INTO products (
              name, slug, sku, description, price, format_label, file_key, file_name, file_size,
              cover_key, cover_name, category_id, subcategory_id, created_by_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            name,
            slug,
            sku,
            description,
            price,
            savedFile.originalName.split('.').pop()?.toUpperCase() || 'FILE',
            savedFile.key,
            savedFile.originalName,
            savedFile.sizeLabel,
            savedCover.key,
            coverFile.originalname,
            categoryId,
            subcategoryId,
            req.cmsAccount!.id,
          );
          return Number(result.lastInsertRowid);
        });
        res.status(201).json({ id, slug, sku, coverUrl: savedCover.url });
      } catch (error) {
        res.status(isUniqueError(error) ? 409 : 400).json({ error: errorMessage(error) });
      }
    },
  );

  cms.patch('/products/:id', async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID produk tidak valid.' });
      return;
    }
    const existing = queryOne<{ id: number; created_by_id: number | null }>(
      'SELECT id, created_by_id FROM products WHERE id = ?',
      id,
    );
    if (!existing) {
      res.status(404).json({ error: 'Produk tidak ditemukan.' });
      return;
    }
    if (!canPerformWithContext(req, res, 'products:update:all', { resourceOwnerId: existing.created_by_id })) {
      return;
    }
    try {
      const name = String(req.body?.name || '').trim();
      const slug = slugify(String(req.body?.slug || name), 'produk');
      const sku = String(req.body?.sku || '').trim();
      const description = String(req.body?.description || '').trim();
      const price = Math.max(0, Math.round(Number(req.body?.price) || 0));
      const categoryId = parsePositiveInt(req.body?.categoryId);
      const subcategoryId = parsePositiveInt(req.body?.subcategoryId) ?? categoryId;
      if (!name || !sku || !categoryId || !subcategoryId) {
        res.status(400).json({ error: 'Data produk tidak lengkap.' });
        return;
      }
      await runWrite(() => {
        stmt(
          `UPDATE products SET name = ?, slug = ?, sku = ?, description = ?, price = ?, category_id = ?, subcategory_id = ?, updated_at = datetime('now') WHERE id = ?`,
        ).run(name, slug, sku, description, price, categoryId, subcategoryId, id);
      });
      res.json({ updated: true });
    } catch (error) {
      res.status(isUniqueError(error) ? 409 : 400).json({ error: errorMessage(error) });
    }
  });

  cms.put('/products/:id/file', requirePermission('products:upload:file'), uploadProductFiles.single('file'), async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id || !req.file) {
      res.status(400).json({ error: 'Produk atau berkas tidak valid.' });
      return;
    }
    const existing = queryOne<{ file_key: string | null; created_by_id: number | null }>(
      'SELECT file_key, created_by_id FROM products WHERE id = ?',
      id,
    );
    if (!existing) {
      res.status(404).json({ error: 'Produk tidak ditemukan.' });
      return;
    }
    if (!canPerformWithContext(req, res, 'products:update:all', { resourceOwnerId: existing.created_by_id })) {
      return;
    }
    try {
      const saved = await saveProductFile(req.file.buffer, req.file.originalname);
      await runWrite(() => {
        stmt(`UPDATE products SET file_key = ?, file_name = ?, file_size = ?, updated_at = datetime('now') WHERE id = ?`)
          .run(saved.key, saved.originalName, saved.sizeLabel, id);
      });
      await deleteStorageFile('products/files', existing.file_key);
      res.json({ fileName: saved.originalName, fileSize: saved.sizeLabel });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });

  cms.put('/products/:id/cover', requirePermission('products:upload:cover'), uploadImage.single('cover'), async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id || !req.file) {
      res.status(400).json({ error: 'Produk atau sampul tidak valid.' });
      return;
    }
    const existing = queryOne<{ cover_key: string | null; created_by_id: number | null }>(
      'SELECT cover_key, created_by_id FROM products WHERE id = ?',
      id,
    );
    if (!existing) {
      res.status(404).json({ error: 'Produk tidak ditemukan.' });
      return;
    }
    if (!canPerformWithContext(req, res, 'products:update:all', { resourceOwnerId: existing.created_by_id })) {
      return;
    }
    try {
      const saved = await saveOptimizedImage('products/covers', req.file.buffer, 'product_cover', req.file.mimetype);
      await runWrite(() => {
        stmt(`UPDATE products SET cover_key = ?, cover_name = ?, updated_at = datetime('now') WHERE id = ?`)
          .run(saved.key, req.file!.originalname, id);
      });
      await deleteStorageFile('products/covers', existing.cover_key);
      res.json({ coverUrl: saved.url });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });

  cms.delete('/products/:id', async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID produk tidak valid.' });
      return;
    }
    const existing = queryOne<{ file_key: string | null; cover_key: string | null; created_by_id: number | null }>(
      'SELECT file_key, cover_key, created_by_id FROM products WHERE id = ?',
      id,
    );
    if (!existing) {
      res.status(404).json({ error: 'Produk tidak ditemukan.' });
      return;
    }
    if (!canPerformWithContext(req, res, 'products:delete:all', { resourceOwnerId: existing.created_by_id })) {
      return;
    }
    await runWrite(() => stmt('DELETE FROM products WHERE id = ?').run(id));
    await deleteStorageFile('products/files', existing.file_key);
    await deleteStorageFile('products/covers', existing.cover_key);
    res.json({ deleted: true });
  });

  // Orders listing
  cms.get('/orders', requirePermission('orders:read:all'), (req, res) => {
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 25));
    const requestedPage = Math.max(1, Number(req.query.page) || 1);
    const search = String(req.query.search || '').trim();
    const status = String(req.query.status || '').trim();

    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (status && ['PENDING_PAYMENT', 'COMPLETED', 'EXPIRED', 'CANCELLED'].includes(status)) {
      conditions.push('status = ?');
      params.push(status);
    }
    if (search) {
      conditions.push('(order_number LIKE ? OR customer_name LIKE ? OR customer_email LIKE ?)');
      const pattern = `%${search}%`;
      params.push(pattern, pattern, pattern);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const total = Number(
      queryOne<{ c: number }>(`SELECT COUNT(*) AS c FROM store_orders ${whereClause}`, ...params)?.c ?? 0,
    );
    const pages = Math.ceil(total / pageSize);
    const page = pages ? Math.min(requestedPage, pages) : 1;
    const offset = (page - 1) * pageSize;

    const orders = queryAll<{
      id: number;
      order_number: string;
      customer_name: string;
      customer_email: string;
      total: number;
      status: string;
      payment_status: string;
      payment_method: string;
      created_at: string;
    }>(
      `SELECT id, order_number, customer_name, customer_email, total, status, payment_status, payment_method, created_at
       FROM store_orders ${whereClause}
       ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      ...params,
      pageSize,
      offset,
    );

    const mapped = orders.map((order) => {
      const items = queryAll<{ product_name: string; sku: string; quantity: number }>(
        'SELECT product_name, sku, quantity FROM store_order_items WHERE order_id = ? ORDER BY id ASC',
        order.id,
      );
      return {
        customerName: order.customer_name,
        customerEmail: order.customer_email,
        productName: items.map((i) => `${i.product_name} × ${i.quantity}`).join(', '),
        sku: items.map((i) => i.sku).join(', '),
        ordersId: order.order_number,
        price: order.total,
        status: order.status,
        paymentStatus: order.payment_status,
        paymentMethod: order.payment_method,
        createdAt: order.created_at,
      };
    });

    res.json({ ordersAvailable: true, total, page, pageSize, pages, orders: mapped });
  });

  // Sliders CRUD (Owner default; delegatable via policy)
  cms.get('/sliders', requirePermission('sliders:read:all'), (_req, res) => {
    const sliders = queryAll<{
      id: number;
      image_key: string;
      alt_text: string;
      cta_href: string;
      is_active: number;
      sort_order: number;
    }>('SELECT * FROM sliders ORDER BY sort_order ASC, id ASC');
    res.json({
      sliders: sliders.map((s) => ({
        id: s.id,
        imageUrl: `/media/sliders/${s.image_key}`,
        altText: s.alt_text,
        ctaHref: s.cta_href,
        isActive: s.is_active === 1,
        sortOrder: s.sort_order,
      })),
    });
  });

  cms.post('/sliders', requirePermission('sliders:create:all'), uploadImage.single('image'), async (req, res) => {
    if (!req.file) {
      res.status(400).json({ error: 'Pilih gambar slider.' });
      return;
    }
    try {
      const saved = await saveOptimizedImage('sliders', req.file.buffer, 'slider', req.file.mimetype);
      const altText = String(req.body?.altText || 'Banner Diginala').trim();
      const ctaHref = String(req.body?.ctaHref || '/products').trim();
      const sortOrder = Number(req.body?.sortOrder) || 0;
      const id = await runWrite(() => {
        const result = stmt(
          `INSERT INTO sliders (image_key, alt_text, cta_href, sort_order) VALUES (?, ?, ?, ?)`,
        ).run(saved.key, altText, ctaHref.startsWith('/') ? ctaHref : '/products', sortOrder);
        return Number(result.lastInsertRowid);
      });
      res.status(201).json({ id, imageUrl: saved.url, altText, ctaHref, sortOrder });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });

  cms.patch('/sliders/:id', requirePermission('sliders:update:all'), async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID slider tidak valid.' });
      return;
    }
    const existing = queryOne<{ id: number; alt_text: string; cta_href: string; sort_order: number; is_active: number }>(
      'SELECT id, alt_text, cta_href, sort_order, is_active FROM sliders WHERE id = ?',
      id,
    );
    if (!existing) {
      res.status(404).json({ error: 'Slider tidak ditemukan.' });
      return;
    }
    const altText = req.body?.altText !== undefined ? String(req.body.altText).trim() : existing.alt_text;
    const rawCta = req.body?.ctaHref !== undefined ? String(req.body.ctaHref).trim() : existing.cta_href;
    const ctaHref = rawCta.startsWith('/') ? rawCta : existing.cta_href;
    const sortOrder = req.body?.sortOrder !== undefined ? Number(req.body.sortOrder) || 0 : existing.sort_order;
    const isActive = req.body?.isActive !== undefined ? (req.body.isActive ? 1 : 0) : existing.is_active;
    await runWrite(() => {
      stmt(`UPDATE sliders SET alt_text = ?, cta_href = ?, sort_order = ?, is_active = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(altText, ctaHref, sortOrder, isActive, id);
    });
    res.json({ id, altText, ctaHref, sortOrder, isActive: isActive === 1 });
  });

  cms.delete('/sliders/:id', requirePermission('sliders:delete:all'), async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID slider tidak valid.' });
      return;
    }
    const existing = queryOne<{ image_key: string }>('SELECT image_key FROM sliders WHERE id = ?', id);
    if (!existing) {
      res.status(404).json({ error: 'Slider tidak ditemukan.' });
      return;
    }
    await runWrite(() => stmt('DELETE FROM sliders WHERE id = ?').run(id));
    await deleteStorageFile('sliders', existing.image_key);
    res.json({ deleted: true });
  });

  // APIQris Integration (SOVEREIGN: absolute env-verified Owner ONLY)
  cms.get('/integrations/apiqris', requireAbsoluteOwner, (_req, res) => {
    const row = queryOne<{ callback_url: string; updated_at: string }>(
      `SELECT callback_url, updated_at FROM payment_integrations WHERE provider = 'APIQRIS'`,
    );
    res.json({
      configured: Boolean(row),
      callbackUrl: row?.callback_url || `${DOMAINS.api}/api/payment-gateway/apiqris/webhook`,
      updatedAt: row?.updated_at || null,
    });
  });

  cms.put('/integrations/apiqris', requireAbsoluteOwner, async (req, res) => {
    const apiKey = String(req.body?.apiKey || '').trim();
    const webhookSecret = String(req.body?.webhookSecret || '').trim();
    if (!apiKey || !webhookSecret) {
      res.status(400).json({ error: 'API key dan webhook secret wajib diisi.' });
      return;
    }
    const callbackUrl = `${DOMAINS.api}/api/payment-gateway/apiqris/webhook`;
    const encrypted = encryptApiQrisCredentials({ apiKey, webhookSecret });
    await runWrite(() => {
      stmt(
        `INSERT INTO payment_integrations (provider, credentials_ciphertext, callback_url)
         VALUES ('APIQRIS', ?, ?)
         ON CONFLICT(provider) DO UPDATE SET credentials_ciphertext = excluded.credentials_ciphertext, callback_url = excluded.callback_url, updated_at = datetime('now')`,
      ).run(encrypted, callbackUrl);
    });
    res.json({ configured: true, callbackUrl });
  });

  cms.post('/integrations/apiqris/test', requireAbsoluteOwner, async (_req, res) => {
    const row = queryOne<{ credentials_ciphertext: string; callback_url: string }>(
      `SELECT credentials_ciphertext, callback_url FROM payment_integrations WHERE provider = 'APIQRIS'`,
    );
    if (!row) {
      res.status(404).json({ error: 'Integrasi APIQris belum dikonfigurasi.' });
      return;
    }
    let creds;
    try {
      creds = decryptApiQrisCredentials(row.credentials_ciphertext);
      if (!creds.apiKey || !creds.webhookSecret) throw new Error('Kredensial kosong.');
    } catch (error) {
      res.status(500).json({ error: errorMessage(error, 'Kredensial APIQris tidak dapat didekripsi.') });
      return;
    }
    try {
      const account = await createApiQrisClient(creds.apiKey).getAccount();
      res.json({
        ok: true,
        callbackUrl: row.callback_url,
        merchantName: account.name,
        mode: account.mode,
      });
    } catch (error) {
      res.status(502).json({ error: errorMessage(error, 'Koneksi ke APIQris gagal.') });
    }
  });

  cms.delete('/integrations/apiqris', requireAbsoluteOwner, async (_req, res) => {
    await runWrite(() => stmt(`DELETE FROM payment_integrations WHERE provider = 'APIQRIS'`).run());
    res.json({ configured: false });
  });

  // Permission catalog (SOVEREIGN: absolute Owner only)
  cms.get('/permissions/catalog', requireAbsoluteOwner, (_req, res) => {
    res.json({ catalog: PERMISSION_CATALOG });
  });

  // Admins & Polymorphic Permissions CRUD (SOVEREIGN: absolute env-verified Owner ONLY)
  cms.get('/admins', requireAbsoluteOwner, (_req, res) => {
    const rows = queryAll<{
      id: number;
      name: string;
      email: string;
      role: 'OWNER' | 'ADMIN';
      owner_key: string | null;
      is_active: number;
      allow_permissions: string;
      deny_permissions: string;
      policy_version: number;
      avatar_url: string | null;
      created_at: string;
    }>(
      `SELECT id, name, email, role, owner_key, is_active, allow_permissions, deny_permissions, policy_version, avatar_url, created_at
       FROM users ORDER BY role DESC, id ASC`,
    );
    res.json({
      admins: rows.map((u) => {
        const allowPermissions = parsePermissionList(u.allow_permissions);
        const denyPermissions = parsePermissionList(u.deny_permissions);
        const effectivePermissions = resolveEffectivePermissions({
          id: u.id,
          email: u.email,
          role: u.role,
          ownerKey: u.owner_key,
          isActive: u.is_active === 1,
          allowPermissions,
          denyPermissions,
          policyVersion: Number(u.policy_version) || 1,
        });
        return {
          id: u.id,
          name: u.name,
          username: u.email.split('@')[0] || u.email,
          email: u.email,
          role: u.role,
          isOwnerLocked: u.role === 'OWNER',
          isActive: u.is_active === 1,
          allowPermissions: u.role === 'OWNER' ? ['*'] : allowPermissions,
          denyPermissions: u.role === 'OWNER' ? [] : denyPermissions,
          effectivePermissions,
          policyVersion: Number(u.policy_version) || 1,
          avatarUrl: u.avatar_url,
          createdAt: u.created_at,
        };
      }),
    });
  });

  cms.post('/admins', requireAbsoluteOwner, async (req, res) => {
    if (req.body?.role !== undefined && String(req.body.role).toUpperCase() !== 'ADMIN') {
      res.status(403).json({
        error: 'Role OWNER tidak boleh dibuat lewat CMS. Hanya ada 1 Owner yang dikonfigurasi lewat .env.',
      });
      return;
    }
    const name = String(req.body?.name || '').trim();
    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!name || !/^[a-z0-9._-]+$/.test(username) || password.length < 8) {
      res.status(400).json({ error: 'Nama, username valid, dan sandi minimal 8 karakter wajib diisi.' });
      return;
    }
    const { allow, deny, rejectedSovereign } = sanitizeAdminPermissionLists(
      req.body?.allowPermissions,
      req.body?.denyPermissions,
    );
    if (rejectedSovereign.length > 0) {
      res.status(403).json({
        error: `Izin absolut Owner tidak dapat didelegasikan ke Admin: ${rejectedSovereign.join(', ')}`,
      });
      return;
    }
    const email = `${username}@diginala.com`;
    const passwordHash = await hashPassword(password);
    try {
      const id = await runWrite(() => {
        const result = stmt(
          `INSERT INTO users (name, email, role, password_hash, is_active, allow_permissions, deny_permissions, policy_version, permissions_updated_at)
           VALUES (?, ?, 'ADMIN', ?, 1, ?, ?, 1, datetime('now'))`,
        ).run(name, email, passwordHash, JSON.stringify(allow), JSON.stringify(deny));
        return Number(result.lastInsertRowid);
      });
      res.status(201).json({
        admin: {
          id,
          name,
          username,
          email,
          role: 'ADMIN',
          isOwnerLocked: false,
          isActive: true,
          allowPermissions: allow,
          denyPermissions: deny,
          policyVersion: 1,
          avatarUrl: null,
        },
      });
    } catch (error) {
      res.status(isUniqueError(error) ? 409 : 400).json({
        error: isUniqueError(error) ? 'Username/email admin sudah digunakan.' : errorMessage(error),
      });
    }
  });

  cms.patch('/admins/:id', requireAbsoluteOwner, async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID admin tidak valid.' });
      return;
    }
    const existing = queryOne<{
      id: number;
      name: string;
      email: string;
      role: 'OWNER' | 'ADMIN';
      is_active: number;
      allow_permissions: string;
      deny_permissions: string;
      policy_version: number;
    }>(
      'SELECT id, name, email, role, is_active, allow_permissions, deny_permissions, policy_version FROM users WHERE id = ?',
      id,
    );
    if (!existing) {
      res.status(404).json({ error: 'Admin tidak ditemukan.' });
      return;
    }
    if (existing.role === 'OWNER') {
      res.status(403).json({
        error: 'Akun Owner bersifat absolut dan hanya dapat diubah melalui variabel environment (.env).',
      });
      return;
    }
    if (req.body?.role !== undefined && String(req.body.role).toUpperCase() !== 'ADMIN') {
      res.status(403).json({
        error: 'Promosi Admin menjadi Owner dilarang keras. Hanya ada 1 Owner dari .env.',
      });
      return;
    }
    const name = req.body?.name !== undefined ? String(req.body.name).trim() : existing.name;
    const isActive = req.body?.isActive !== undefined ? (req.body.isActive ? 1 : 0) : existing.is_active;
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (password && password.length < 8) {
      res.status(400).json({ error: 'Sandi minimal 8 karakter.' });
      return;
    }
    const updatingPerms =
      req.body?.allowPermissions !== undefined || req.body?.denyPermissions !== undefined;
    const sanitized = updatingPerms
      ? sanitizeAdminPermissionLists(
          req.body?.allowPermissions ?? parsePermissionList(existing.allow_permissions),
          req.body?.denyPermissions ?? parsePermissionList(existing.deny_permissions),
        )
      : null;
    if (sanitized && sanitized.rejectedSovereign.length > 0) {
      res.status(403).json({
        error: `Izin absolut Owner tidak dapat didelegasikan ke Admin: ${sanitized.rejectedSovereign.join(', ')}`,
      });
      return;
    }
    const nextHash = password ? await hashPassword(password) : null;
    const bumpPolicy = Boolean(nextHash || updatingPerms || isActive !== existing.is_active);
    const nextPolicyVersion = Number(existing.policy_version || 1) + (bumpPolicy ? 1 : 0);

    await runTransaction(() => {
      const sets: string[] = ['name = ?', 'is_active = ?', 'policy_version = ?', "updated_at = datetime('now')"];
      const params: Array<string | number> = [name, isActive, nextPolicyVersion];
      if (nextHash) {
        sets.push('password_hash = ?');
        params.push(nextHash);
      }
      if (sanitized) {
        sets.push('allow_permissions = ?', 'deny_permissions = ?', "permissions_updated_at = datetime('now')");
        params.push(JSON.stringify(sanitized.allow), JSON.stringify(sanitized.deny));
      }
      params.push(id);
      stmt(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...params);
      if (isActive === 0 || bumpPolicy) {
        stmt(`DELETE FROM sessions WHERE scope = 'CMS' AND subject_id = ?`).run(id);
      }
    });
    res.json({
      id,
      name,
      email: existing.email,
      role: existing.role,
      isActive: isActive === 1,
      policyVersion: nextPolicyVersion,
    });
  });

  cms.put('/admins/:id/permissions', requireAbsoluteOwner, async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID admin tidak valid.' });
      return;
    }
    const existing = queryOne<{
      id: number;
      email: string;
      role: 'OWNER' | 'ADMIN';
      owner_key: string | null;
      is_active: number;
      policy_version: number;
    }>('SELECT id, email, role, owner_key, is_active, policy_version FROM users WHERE id = ?', id);
    if (!existing) {
      res.status(404).json({ error: 'Admin tidak ditemukan.' });
      return;
    }
    if (existing.role === 'OWNER') {
      res.status(403).json({
        error: 'Izin Owner bersifat absolut dan tidak dapat dibatasi atau diubah.',
      });
      return;
    }
    const { allow, deny, rejectedSovereign } = sanitizeAdminPermissionLists(
      req.body?.allowPermissions,
      req.body?.denyPermissions,
    );
    if (rejectedSovereign.length > 0) {
      res.status(403).json({
        error: `Izin absolut Owner tidak dapat didelegasikan ke Admin: ${rejectedSovereign.join(', ')}`,
      });
      return;
    }
    const nextPolicyVersion = Number(existing.policy_version || 1) + 1;
    await runTransaction(() => {
      stmt(
        `UPDATE users
         SET allow_permissions = ?, deny_permissions = ?, policy_version = ?,
             permissions_updated_at = datetime('now'), updated_at = datetime('now')
         WHERE id = ?`,
      ).run(JSON.stringify(allow), JSON.stringify(deny), nextPolicyVersion, id);
      stmt(`DELETE FROM sessions WHERE scope = 'CMS' AND subject_id = ?`).run(id);
    });
    const effectivePermissions = resolveEffectivePermissions({
      id: existing.id,
      email: existing.email,
      role: existing.role,
      ownerKey: existing.owner_key,
      isActive: existing.is_active === 1,
      allowPermissions: allow,
      denyPermissions: deny,
      policyVersion: nextPolicyVersion,
    });
    res.json({
      id,
      allowPermissions: allow,
      denyPermissions: deny,
      effectivePermissions,
      policyVersion: nextPolicyVersion,
    });
  });

  cms.delete('/admins/:id', requireAbsoluteOwner, async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID admin tidak valid.' });
      return;
    }
    const existing = queryOne<{ id: number; role: string; avatar_url: string | null }>(
      'SELECT id, role, avatar_url FROM users WHERE id = ?',
      id,
    );
    if (!existing) {
      res.status(404).json({ error: 'Admin tidak ditemukan.' });
      return;
    }
    if (existing.role === 'OWNER') {
      res.status(403).json({ error: 'Akun owner tidak dapat dihapus.' });
      return;
    }
    await runTransaction(() => {
      stmt(`DELETE FROM sessions WHERE scope = 'CMS' AND subject_id = ?`).run(id);
      stmt('DELETE FROM users WHERE id = ?').run(id);
    });
    await deleteStorageFile('avatars', existing.avatar_url);
    res.json({ deleted: true });
  });

  // Customers listing & status toggle (polymorphic: options vs full detail)
  cms.get('/customers', (req, res) => {
    if (req.query.mode === 'options') {
      if (!canPerformWithContext(req, res, 'customers:read:options', {})) return;
      const options = queryAll<{ id: number; name: string }>(
        'SELECT id, name FROM customers ORDER BY name ASC',
      );
      res.json({ customers: options });
      return;
    }
    if (!canPerformWithContext(req, res, 'customers:read:all', {})) return;
    const rows = queryAll<{
      id: number;
      name: string;
      email: string;
      whatsapp: string;
      username: string;
      is_active: number;
      created_at: string;
      order_count: number;
      paid_total: number;
      last_order: string | null;
    }>(`
      SELECT
        c.id, c.name, c.email, c.whatsapp, c.username, c.is_active, c.created_at,
        COUNT(o.id) AS order_count,
        COALESCE(SUM(CASE WHEN o.payment_status = 'PAID' THEN o.total ELSE 0 END), 0) AS paid_total,
        MAX(o.created_at) AS last_order
      FROM customers c
      LEFT JOIN store_orders o ON o.customer_id = c.id
      GROUP BY c.id
      ORDER BY c.created_at DESC
    `);
    res.json({
      customers: rows.map((c) => ({
        id: c.id,
        name: c.name,
        email: c.email,
        whatsapp: c.whatsapp,
        username: c.username,
        isActive: c.is_active === 1,
        orderCount: Number(c.order_count),
        paidTotal: Number(c.paid_total),
        lastOrder: c.last_order || c.created_at,
        createdAt: c.created_at,
      })),
    });
  });

  cms.patch('/customers/:id', requirePermission('customers:update:all'), async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID pelanggan tidak valid.' });
      return;
    }
    const existing = queryOne<{ id: number; name: string; is_active: number }>(
      'SELECT id, name, is_active FROM customers WHERE id = ?',
      id,
    );
    if (!existing) {
      res.status(404).json({ error: 'Pelanggan tidak ditemukan.' });
      return;
    }
    const name = req.body?.name !== undefined ? String(req.body.name).trim() : existing.name;
    const isActive = req.body?.isActive !== undefined ? (req.body.isActive ? 1 : 0) : existing.is_active;
    await runWrite(() => {
      stmt(`UPDATE customers SET name = ?, is_active = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(name, isActive, id);
      if (isActive === 0) {
        stmt(`DELETE FROM sessions WHERE scope = 'STORE' AND subject_id = ?`).run(id);
      }
    });
    res.json({ id, name, isActive: isActive === 1 });
  });

  cms.delete('/customers/:id', requirePermission('customers:delete:all'), async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID pelanggan tidak valid.' });
      return;
    }
    try {
      await runTransaction(() => {
        stmt(`DELETE FROM sessions WHERE scope = 'STORE' AND subject_id = ?`).run(id);
        stmt('DELETE FROM customers WHERE id = ?').run(id);
      });
      res.json({ deleted: true });
    } catch (error) {
      res.status(409).json({ error: errorMessage(error, 'Pelanggan memiliki riwayat pesanan dan tidak dapat dihapus.') });
    }
  });

  // Promotions CRUD (Diskon & Voucher, Owner default; delegatable via policy)
  cms.get('/promotions', requirePermission('promotions:read:all'), (_req, res) => {
    const rows = queryAll<{
      id: number;
      name: string;
      type: string;
      code: string | null;
      scope: string;
      target_name: string;
      discount_type: string;
      discount_value: number;
      min_order_amount: number;
      max_discount: number | null;
      is_active: number;
      created_at: string;
    }>('SELECT * FROM promotions ORDER BY created_at DESC, id DESC');
    res.json({
      promotions: rows.map((p) => ({
        id: p.id,
        name: p.name,
        kind: p.type === 'VOUCHER' ? 'Voucher' : 'Diskon',
        code: p.code || '',
        scope: p.scope || 'Global',
        targetName: p.target_name || '',
        discountType: p.discount_type === 'PERCENT' ? 'Persentase' : 'Nominal',
        discountValue: p.discount_value,
        minOrderAmount: p.min_order_amount,
        maxDiscount: p.max_discount,
        isActive: p.is_active === 1,
        createdAt: p.created_at,
      })),
    });
  });

  cms.post('/promotions', requirePermission('promotions:create:all'), async (req, res) => {
    const name = String(req.body?.name || '').trim();
    const isVoucher = req.body?.kind === 'Voucher' || req.body?.type === 'VOUCHER';
    const type = isVoucher ? 'VOUCHER' : 'GLOBAL';
    const code = isVoucher ? String(req.body?.code || '').trim().toUpperCase() : null;
    const scope = String(req.body?.scope || 'Global').trim();
    const targetName = String(req.body?.targetName || '').trim();
    const discountType = req.body?.discountType === 'Persentase' || req.body?.discountType === 'PERCENT' ? 'PERCENT' : 'FIXED';
    const discountValue = Number(req.body?.discountValue);
    const minOrderAmount = Math.max(0, Number(req.body?.minOrderAmount) || 0);
    const maxDiscount = req.body?.maxDiscount ? Math.max(0, Number(req.body.maxDiscount)) : null;
    const isActive = req.body?.isActive === false ? 0 : 1;

    if (!name || !Number.isFinite(discountValue) || discountValue <= 0 || (isVoucher && !code)) {
      res.status(400).json({ error: 'Lengkapi data promosi dengan nilai potongan yang valid.' });
      return;
    }
    if (discountType === 'PERCENT' && discountValue > 100) {
      res.status(400).json({ error: 'Persentase diskon maksimal 100%.' });
      return;
    }
    try {
      const id = await runWrite(() => {
        const result = stmt(
          `INSERT INTO promotions (name, type, code, scope, target_name, discount_type, discount_value, min_order_amount, max_discount, is_active)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(name, type, code, scope, targetName, discountType, Math.round(discountValue), Math.round(minOrderAmount), maxDiscount, isActive);
        return Number(result.lastInsertRowid);
      });
      res.status(201).json({ id });
    } catch (error) {
      res.status(isUniqueError(error) ? 409 : 400).json({
        error: isUniqueError(error) ? 'Kode voucher sudah digunakan.' : errorMessage(error),
      });
    }
  });

  cms.patch('/promotions/:id', requirePermission('promotions:update:all'), async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID promosi tidak valid.' });
      return;
    }
    const existing = queryOne<Record<string, unknown>>('SELECT * FROM promotions WHERE id = ?', id);
    if (!existing) {
      res.status(404).json({ error: 'Promosi tidak ditemukan.' });
      return;
    }
    const name = req.body?.name !== undefined ? String(req.body.name).trim() : String(existing.name);
    const scope = req.body?.scope !== undefined ? String(req.body.scope).trim() : String(existing.scope || 'Global');
    const targetName = req.body?.targetName !== undefined ? String(req.body.targetName).trim() : String(existing.target_name || '');
    const discountType = req.body?.discountType !== undefined
      ? (req.body.discountType === 'Persentase' || req.body.discountType === 'PERCENT' ? 'PERCENT' : 'FIXED')
      : String(existing.discount_type);
    const discountValue = req.body?.discountValue !== undefined ? Math.round(Number(req.body.discountValue)) : Number(existing.discount_value);
    const isActive = req.body?.isActive !== undefined ? (req.body.isActive ? 1 : 0) : Number(existing.is_active);
    const code = req.body?.code !== undefined
      ? (String(req.body.code).trim().toUpperCase() || null)
      : (existing.code as string | null);

    try {
      await runWrite(() => {
        stmt(
          `UPDATE promotions SET name = ?, code = ?, scope = ?, target_name = ?, discount_type = ?, discount_value = ?, is_active = ?, updated_at = datetime('now') WHERE id = ?`,
        ).run(name, code, scope, targetName, discountType, discountValue, isActive, id);
      });
      res.json({ id, isActive: isActive === 1 });
    } catch (error) {
      res.status(isUniqueError(error) ? 409 : 400).json({ error: errorMessage(error) });
    }
  });

  cms.delete('/promotions/:id', requirePermission('promotions:delete:all'), async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID promosi tidak valid.' });
      return;
    }
    await runWrite(() => stmt('DELETE FROM promotions WHERE id = ?').run(id));
    res.json({ deleted: true });
  });

  // Notifications CRUD
  cms.get('/notifications', requirePermission('notifications:read:all'), (_req, res) => {
    const rows = queryAll<{
      id: number;
      title: string;
      message: string;
      type: string;
      link: string | null;
      link_label: string | null;
      recipients_json: string;
      is_active: number;
      created_at: string;
    }>('SELECT * FROM notifications ORDER BY created_at DESC, id DESC');
    res.json({
      notifications: rows.map((n) => ({
        id: n.id,
        title: n.title,
        message: n.message,
        type: n.type,
        link: n.link || '',
        linkLabel: n.link_label || '',
        recipients: (() => {
          try {
            const parsed = JSON.parse(n.recipients_json || '[]');
            return Array.isArray(parsed) ? parsed.map(String) : [];
          } catch {
            return [];
          }
        })(),
        isActive: n.is_active === 1,
        createdAt: n.created_at,
      })),
    });
  });

  cms.post('/notifications', requirePermission('notifications:create:all'), async (req, res) => {
    const title = String(req.body?.title || '').trim();
    const message = String(req.body?.message || '').trim();
    const type = String(req.body?.type || 'Informasi').trim();
    const link = String(req.body?.link || '').trim() || null;
    const linkLabel = String(req.body?.linkLabel || '').trim() || null;
    const recipients = Array.isArray(req.body?.recipients) ? req.body.recipients.map(String) : [];
    const isActive = req.body?.isActive === false ? 0 : 1;
    if (!title || !message) {
      res.status(400).json({ error: 'Judul dan pesan notifikasi wajib diisi.' });
      return;
    }
    const id = await runWrite(() => {
      const r = stmt(
        `INSERT INTO notifications (title, message, type, link, link_label, recipients_json, is_active)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(title, message, type, link, linkLabel, JSON.stringify(recipients), isActive);
      return Number(r.lastInsertRowid);
    });
    res.status(201).json({ id });
  });

  cms.patch('/notifications/:id', requirePermission('notifications:update:all'), async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID notifikasi tidak valid.' });
      return;
    }
    const existing = queryOne<Record<string, unknown>>('SELECT * FROM notifications WHERE id = ?', id);
    if (!existing) {
      res.status(404).json({ error: 'Notifikasi tidak ditemukan.' });
      return;
    }
    const title = req.body?.title !== undefined ? String(req.body.title).trim() : String(existing.title);
    const message = req.body?.message !== undefined ? String(req.body.message).trim() : String(existing.message);
    const type = req.body?.type !== undefined ? String(req.body.type).trim() : String(existing.type);
    const link = req.body?.link !== undefined ? (String(req.body.link).trim() || null) : (existing.link as string | null);
    const linkLabel = req.body?.linkLabel !== undefined ? (String(req.body.linkLabel).trim() || null) : (existing.link_label as string | null);
    const recipientsJson = req.body?.recipients !== undefined
      ? JSON.stringify(Array.isArray(req.body.recipients) ? req.body.recipients.map(String) : [])
      : String(existing.recipients_json || '[]');
    const isActive = req.body?.isActive !== undefined ? (req.body.isActive ? 1 : 0) : Number(existing.is_active);
    await runWrite(() => {
      stmt(
        `UPDATE notifications SET title = ?, message = ?, type = ?, link = ?, link_label = ?, recipients_json = ?, is_active = ?, updated_at = datetime('now') WHERE id = ?`,
      ).run(title, message, type, link, linkLabel, recipientsJson, isActive, id);
    });
    res.json({ id, isActive: isActive === 1 });
  });

  cms.delete('/notifications/:id', requirePermission('notifications:delete:all'), async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID notifikasi tidak valid.' });
      return;
    }
    await runWrite(() => stmt('DELETE FROM notifications WHERE id = ?').run(id));
    res.json({ deleted: true });
  });

  // Chats (Conversations & Messages)
  cms.get('/chats', requirePermission('chats:read:all'), (_req, res) => {
    const convs = queryAll<{
      id: number;
      customer_name: string;
      customer_email: string;
      product_name: string | null;
      status: string;
      unread: number;
      updated_at: string;
    }>(`
      SELECT cv.id, c.name AS customer_name, c.email AS customer_email, cv.product_name, cv.status, cv.unread, cv.updated_at
      FROM conversations cv
      JOIN customers c ON c.id = cv.customer_id
      ORDER BY cv.updated_at DESC, cv.id DESC
    `);
    const msgs = queryAll<{
      conversation_id: number;
      sender_type: string;
      content: string;
      created_at: string;
    }>('SELECT conversation_id, sender_type, content, created_at FROM messages ORDER BY created_at ASC, id ASC');
    const byConv = new Map<number, Array<{ sender: 'customer' | 'admin'; text: string; time: string }>>();
    for (const m of msgs) {
      const list = byConv.get(m.conversation_id) || [];
      list.push({
        sender: m.sender_type === 'ADMIN' ? 'admin' : 'customer',
        text: m.content,
        time: m.created_at,
      });
      byConv.set(m.conversation_id, list);
    }
    res.json({
      conversations: convs.map((cv) => ({
        id: String(cv.id),
        name: cv.customer_name,
        email: cv.customer_email,
        context: cv.product_name || 'Pertanyaan Umum',
        status: cv.status === 'CLOSED' ? 'CLOSED' : 'OPEN',
        unread: cv.unread === 1,
        messages: byConv.get(cv.id) || [],
      })),
    });
  });

  cms.patch('/chats/:id', requirePermission('chats:update:all'), async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID percakapan tidak valid.' });
      return;
    }
    const existing = queryOne<{ id: number; unread: number; status: string }>(
      'SELECT id, unread, status FROM conversations WHERE id = ?',
      id,
    );
    if (!existing) {
      res.status(404).json({ error: 'Percakapan tidak ditemukan.' });
      return;
    }
    const unread = req.body?.unread !== undefined ? (req.body.unread ? 1 : 0) : existing.unread;
    const status = req.body?.status === 'CLOSED' || req.body?.status === 'OPEN' ? req.body.status : existing.status;
    await runWrite(() => {
      stmt(`UPDATE conversations SET unread = ?, status = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(unread, status, id);
    });
    res.json({ id: String(id), unread: unread === 1, status });
  });

  cms.post('/chats/:id/messages', requirePermission('chats:reply:all'), async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    const content = String(req.body?.text || req.body?.content || '').trim();
    if (!id || !content) {
      res.status(400).json({ error: 'Pesan balasan wajib diisi.' });
      return;
    }
    const existing = queryOne<{ id: number; status: string }>('SELECT id, status FROM conversations WHERE id = ?', id);
    if (!existing) {
      res.status(404).json({ error: 'Percakapan tidak ditemukan.' });
      return;
    }
    if (existing.status !== 'OPEN') {
      res.status(400).json({ error: 'Percakapan sudah ditutup.' });
      return;
    }
    const nowIso = new Date().toISOString();
    await runTransaction(() => {
      stmt(
        `INSERT INTO messages (conversation_id, sender_type, sender_name, content) VALUES (?, 'ADMIN', ?, ?)`,
      ).run(id, req.cmsAccount!.name, content);
      stmt(`UPDATE conversations SET unread = 0, updated_at = datetime('now') WHERE id = ?`).run(id);
    });
    res.status(201).json({ message: { sender: 'admin', text: content, time: nowIso } });
  });

  cms.delete('/chats/:id', requirePermission('chats:delete:all'), async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID percakapan tidak valid.' });
      return;
    }
    await runWrite(() => stmt('DELETE FROM conversations WHERE id = ?').run(id));
    res.json({ deleted: true });
  });

  // Mailbox (SQLite-persisted inbox/sent + optional SMTP delivery)
  cms.get('/mailbox', requirePermission('mailbox:read:all'), (req, res) => {
    const rows = queryAll<{
      id: number;
      folder: 'INBOX' | 'Sent';
      subject: string;
      sender_name: string;
      sender_email: string;
      recipients: string;
      body: string;
      unread: number;
      created_at: string;
    }>('SELECT * FROM mailbox_messages ORDER BY created_at DESC, id DESC');
    res.json({
      smtpConfigured: isSmtpConfigured(),
      accountEmail: req.cmsAccount!.email,
      messages: rows.map((m) => ({
        id: String(m.id),
        folder: m.folder,
        subject: m.subject,
        sender: m.sender_name,
        senderEmail: m.sender_email,
        recipients: m.recipients,
        text: m.body,
        date: m.created_at,
        unread: m.unread === 1,
      })),
    });
  });

  cms.post('/mailbox', requirePermission('mailbox:send:all'), async (req, res) => {
    const to = String(req.body?.to || '').trim();
    const subject = String(req.body?.subject || '').trim();
    const text = String(req.body?.text || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to) || !subject || !text) {
      res.status(400).json({ error: 'Alamat tujuan, subjek, dan isi pesan wajib valid.' });
      return;
    }
    let delivered = false;
    if (isSmtpConfigured()) {
      await sendMail({ to, subject, text });
      delivered = true;
    }
    const id = await runWrite(() => {
      const r = stmt(
        `INSERT INTO mailbox_messages (folder, subject, sender_name, sender_email, recipients, body, unread)
         VALUES ('Sent', ?, ?, ?, ?, ?, 0)`,
      ).run(subject, req.cmsAccount!.name, req.cmsAccount!.email, to, text);
      return Number(r.lastInsertRowid);
    });
    res.status(201).json({
      delivered,
      message: {
        id: String(id),
        folder: 'Sent',
        subject,
        sender: req.cmsAccount!.name,
        senderEmail: req.cmsAccount!.email,
        recipients: to,
        text,
        date: new Date().toISOString(),
        unread: false,
      },
    });
  });

  cms.patch('/mailbox/:id', requirePermission('mailbox:update:all'), async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID email tidak valid.' });
      return;
    }
    const unread = req.body?.unread ? 1 : 0;
    await runWrite(() => stmt('UPDATE mailbox_messages SET unread = ? WHERE id = ?').run(unread, id));
    res.json({ id: String(id), unread: unread === 1 });
  });

  cms.delete('/mailbox/:id', requirePermission('mailbox:delete:all'), async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID email tidak valid.' });
      return;
    }
    await runWrite(() => stmt('DELETE FROM mailbox_messages WHERE id = ?').run(id));
    res.json({ deleted: true });
  });

  router.use('/api/v1/cms', cms);

  // =========================================================================
  // STOREFRONT MICROSERVICE ROUTES (/api/v1/store/*)
  // =========================================================================
  const store = express.Router();

  store.get('/categories', (_req, res) => {
    const rows = queryAll<CategoryRow>('SELECT * FROM categories ORDER BY name ASC');
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json({ categories: mapCategoryTree(rows) });
  });

  store.get('/sliders', (_req, res) => {
    const sliders = queryAll<{
      id: number;
      image_key: string;
      alt_text: string;
      cta_href: string;
    }>('SELECT id, image_key, alt_text, cta_href FROM sliders WHERE is_active = 1 ORDER BY sort_order ASC, id ASC');
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json({
      sliders: sliders.map((s) => ({
        id: s.id,
        imageUrl: `/media/sliders/${s.image_key}`,
        altText: s.alt_text,
        ctaHref: s.cta_href,
      })),
    });
  });

  store.get('/products', (_req, res) => {
    const { products } = getPublicCatalogSnapshot();
    const bestSellers = [...products].sort((a, b) => b.soldCount - a.soldCount).slice(0, 8);
    const recommendations = [
      ...products.filter((p) => p.promotionPreview),
      ...products.filter((p) => !p.promotionPreview),
    ].slice(0, 12);
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json({ products, bestSellers, recommendations });
  });

  store.get('/promotions', (_req, res) => {
    const rows = queryAll<{
      id: number;
      name: string;
      code: string;
      discount_type: string;
      discount_value: number;
      min_order_amount: number;
      max_discount: number | null;
    }>(`SELECT id, name, code, discount_type, discount_value, min_order_amount, max_discount FROM promotions WHERE type = 'VOUCHER' AND is_active = 1 AND code IS NOT NULL ORDER BY created_at DESC`);
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json({
      vouchers: rows.map((p) => ({
        code: p.code,
        label: p.name,
        discountType: p.discount_type === 'PERCENT' ? 'percent' : 'fixed',
        discountValue: p.discount_value,
        minSubtotal: p.min_order_amount,
        maxDiscount: p.max_discount ?? undefined,
      })),
    });
  });

  store.get('/products/trending', (_req, res) => {
    const rows = queryAll<{ name: string }>(
      'SELECT name FROM products WHERE is_active = 1 ORDER BY views_count DESC, sold_count DESC, updated_at DESC LIMIT 6',
    );
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json({ keywords: rows.map((r) => r.name) });
  });

  store.get('/products/search', (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    const page = Math.max(1, Number(req.query.page) || 1);
    const perPage = Math.min(24, Math.max(1, Number(req.query.perPage) || 12));
    const sort = String(req.query.sort || 'relevance');
    const { products } = getPublicCatalogSnapshot();
    let matched = q
      ? products.filter((p) =>
          [p.name, p.description, p.categoryName, p.subcategoryName, p.sku]
            .join(' ')
            .toLowerCase()
            .includes(q),
        )
      : products;
    if (sort === 'price_asc') matched = [...matched].sort((a, b) => a.price - b.price);
    else if (sort === 'price_desc') matched = [...matched].sort((a, b) => b.price - a.price);
    else if (sort === 'newest') matched = [...matched].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

    const start = (page - 1) * perPage;
    res.setHeader('Cache-Control', 'no-store');
    res.json({ query: q, page, perPage, sort, total: matched.length, products: matched.slice(start, start + perPage) });
  });

  store.get('/products/:id', async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(404).json({ error: 'Produk tidak ditemukan.' });
      return;
    }
    const row = queryOne<ProductRow>(`${PRODUCT_SELECT_SQL} WHERE p.id = ? AND p.is_active = 1`, id);
    if (!row) {
      res.status(404).json({ error: 'Produk tidak ditemukan.' });
      return;
    }
    await runWrite(() => stmt('UPDATE products SET views_count = views_count + 1 WHERE id = ?').run(id));
    res.json({ product: attachPromotionPreview(row, getActiveGlobalPromotions()) });
  });

  // Storefront Auth
  store.get('/auth/csrf', (_req, res) => {
    res.json({ csrfToken: issueCsrfToken(res, 'STORE') });
  });

  store.get('/auth/session', (req, res) => {
    res.json({ authenticated: Boolean(readStoreSession(req)) });
  });

  store.get('/auth/me', requireStoreAuth, (req, res) => {
    res.json({ customer: req.storeCustomer });
  });

  store.get('/auth/username-availability', (req, res) => {
    const username = String(req.query.username || '').trim();
    const valid = /^[A-Za-z0-9][A-Za-z0-9._-]{4,29}$/.test(username);
    if (!valid) {
      res.json({ valid: false, available: false });
      return;
    }
    const exists = queryOne<{ id: number }>('SELECT id FROM customers WHERE lower(username) = lower(?)', username);
    res.json({ valid: true, available: !exists });
  });

  store.post('/auth/register', authLimiter, verifyCsrf('STORE'), async (req: Request, res: Response) => {
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const whatsapp = String(req.body?.whatsapp || '').trim();
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^[A-Za-z0-9][A-Za-z0-9._-]{4,29}$/.test(username) || password.length < 8) {
      res.status(400).json({ error: 'Lengkapi data pendaftaran dengan benar (sandi minimal 8 karakter).' });
      return;
    }
    const conflict = queryOne<{ id: number }>('SELECT id FROM customers WHERE email = ? OR lower(username) = lower(?)', email, username);
    if (conflict) {
      res.status(409).json({ error: 'Email atau username sudah terdaftar.' });
      return;
    }
    const passwordHash = await hashPassword(password);
    if (!isSmtpConfigured()) {
      res.status(503).json({
        error: 'Layanan email OTP (SMTP) belum dikonfigurasi pada server.',
      });
      return;
    }
    const challengeId = randomBytes(16).toString('hex');
    const code = String(randomInt(100000, 999999));
    const expiresAt = Math.floor(Date.now() / 1000) + 900;
    await runWrite(() => {
      stmt(
        `INSERT INTO otp_challenges (id, purpose, email, code_hash, payload_json, expires_at) VALUES (?, 'register', ?, ?, ?, ?)`,
      ).run(challengeId, email, sha256(code), JSON.stringify({ name, email, whatsapp, username, passwordHash }), expiresAt);
    });
    await sendMail({
      to: email,
      subject: 'Kode Verifikasi Diginala',
      text: `Kode OTP pendaftaran Diginala Anda adalah: ${code} (berlaku 15 menit).`,
    });
    res.json({ challengeId });
  });

  store.post('/auth/register/verify', authLimiter, verifyCsrf('STORE'), async (req, res) => {
    const challengeId = String(req.body?.challengeId || '');
    const code = String(req.body?.code || '').trim();
    const nowSec = Math.floor(Date.now() / 1000);
    const challenge = queryOne<{ id: string; code_hash: string; payload_json: string; attempts: number }>(
      `SELECT id, code_hash, payload_json, attempts FROM otp_challenges WHERE id = ? AND purpose = 'register' AND expires_at > ?`,
      challengeId,
      nowSec,
    );
    if (!challenge || challenge.attempts >= 5) {
      res.status(400).json({ error: 'Kode OTP kedaluwarsa atau tidak valid.' });
      return;
    }
    if (challenge.code_hash !== sha256(code)) {
      await runWrite(() => stmt('UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = ?').run(challengeId));
      res.status(400).json({ error: 'Kode OTP salah.' });
      return;
    }
    const payload = JSON.parse(challenge.payload_json) as {
      name: string;
      email: string;
      whatsapp: string;
      username: string;
      passwordHash: string;
    };
    const customerId = await runTransaction(() => {
      stmt('DELETE FROM otp_challenges WHERE id = ?').run(challengeId);
      const r = stmt(
        `INSERT INTO customers (name, email, whatsapp, username, password_hash, email_verified) VALUES (?, ?, ?, ?, ?, 1)`,
      ).run(payload.name, payload.email, payload.whatsapp, payload.username, payload.passwordHash);
      return Number(r.lastInsertRowid);
    });
    createSession(res, 'STORE', customerId);
    res.json({ authenticated: true });
  });

  store.post('/auth/login', authLimiter, verifyCsrf('STORE'), async (req, res) => {
    const identifier = String(req.body?.identifier || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const customer = queryOne<{ id: number; password_hash: string; is_active: number }>(
      'SELECT id, password_hash, is_active FROM customers WHERE email = ? OR lower(username) = ?',
      identifier,
      identifier,
    );
    if (!customer || customer.is_active === 0 || !(await verifyPassword(password, customer.password_hash))) {
      res.status(401).json({ error: 'Email/username atau sandi tidak sesuai.' });
      return;
    }
    cleanupExpiredAuth();
    createSession(res, 'STORE', customer.id);
    res.json({ authenticated: true });
  });

  store.post('/auth/login/verify', authLimiter, verifyCsrf('STORE'), async (req, res) => {
    const challengeId = String(req.body?.challengeId || '');
    const code = String(req.body?.code || '').trim();
    const nowSec = Math.floor(Date.now() / 1000);
    const challenge = queryOne<{ id: string; code_hash: string; payload_json: string | null; attempts: number }>(
      `SELECT id, code_hash, payload_json, attempts FROM otp_challenges WHERE id = ? AND purpose = 'login' AND expires_at > ?`,
      challengeId,
      nowSec,
    );
    if (!challenge || challenge.attempts >= 5) {
      res.status(400).json({ error: 'Kode OTP kedaluwarsa atau tidak valid.' });
      return;
    }
    if (challenge.code_hash !== sha256(code)) {
      await runWrite(() => stmt('UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = ?').run(challengeId));
      res.status(400).json({ error: 'Kode OTP salah.' });
      return;
    }
    const payload = challenge.payload_json ? (JSON.parse(challenge.payload_json) as { customerId?: number }) : {};
    if (!payload.customerId) {
      res.status(400).json({ error: 'Sesi OTP tidak valid.' });
      return;
    }
    await runWrite(() => stmt('DELETE FROM otp_challenges WHERE id = ?').run(challengeId));
    createSession(res, 'STORE', payload.customerId);
    res.json({ authenticated: true });
  });

  store.post('/auth/otp/resend', authLimiter, verifyCsrf('STORE'), async (req, res) => {
    const challengeId = String(req.body?.challengeId || '');
    if (!isSmtpConfigured()) {
      res.status(503).json({ error: 'Layanan email OTP (SMTP) belum dikonfigurasi pada server.' });
      return;
    }
    const challenge = queryOne<{ id: string; purpose: string; email: string }>(
      'SELECT id, purpose, email FROM otp_challenges WHERE id = ?',
      challengeId,
    );
    if (!challenge) {
      res.status(404).json({ error: 'Sesi OTP tidak ditemukan atau sudah berakhir.' });
      return;
    }
    const code = String(randomInt(100000, 999999));
    const expiresAt = Math.floor(Date.now() / 1000) + 900;
    await runWrite(() => {
      stmt('UPDATE otp_challenges SET code_hash = ?, attempts = 0, expires_at = ? WHERE id = ?')
        .run(sha256(code), expiresAt, challengeId);
    });
    await sendMail({
      to: challenge.email,
      subject: 'Kode Verifikasi Baru Diginala',
      text: `Kode OTP Diginala terbaru Anda adalah: ${code} (berlaku 15 menit).`,
    });
    res.json({ resent: true });
  });

  store.post('/auth/forgot-password', authLimiter, verifyCsrf('STORE'), async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'Masukkan alamat email yang valid.' });
      return;
    }
    if (!isSmtpConfigured()) {
      res.status(503).json({ error: 'Layanan email OTP (SMTP) belum dikonfigurasi pada server.' });
      return;
    }
    const challengeId = randomBytes(16).toString('hex');
    const customer = queryOne<{ id: number; email: string }>('SELECT id, email FROM customers WHERE email = ?', email);
    if (customer) {
      const code = String(randomInt(100000, 999999));
      const expiresAt = Math.floor(Date.now() / 1000) + 900;
      await runWrite(() => {
        stmt(
          `INSERT INTO otp_challenges (id, purpose, email, code_hash, payload_json, expires_at) VALUES (?, 'forgot_password', ?, ?, ?, ?)`,
        ).run(challengeId, customer.email, sha256(code), JSON.stringify({ customerId: customer.id }), expiresAt);
      });
      await sendMail({
        to: customer.email,
        subject: 'Kode Reset Sandi Diginala',
        text: `Kode OTP untuk mereset kata sandi Diginala Anda adalah: ${code} (berlaku 15 menit).`,
      });
    }
    // Always return challengeId to prevent account email enumeration.
    res.json({ challengeId });
  });

  store.post('/auth/forgot-password/verify', authLimiter, verifyCsrf('STORE'), async (req, res) => {
    const challengeId = String(req.body?.challengeId || '');
    const code = String(req.body?.code || '').trim();
    const nowSec = Math.floor(Date.now() / 1000);
    const challenge = queryOne<{ id: string; code_hash: string; payload_json: string | null; attempts: number }>(
      `SELECT id, code_hash, payload_json, attempts FROM otp_challenges WHERE id = ? AND purpose = 'forgot_password' AND expires_at > ?`,
      challengeId,
      nowSec,
    );
    if (!challenge || challenge.attempts >= 5) {
      res.status(400).json({ error: 'Kode OTP kedaluwarsa atau tidak valid.' });
      return;
    }
    if (challenge.code_hash !== sha256(code)) {
      await runWrite(() => stmt('UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = ?').run(challengeId));
      res.status(400).json({ error: 'Kode OTP salah.' });
      return;
    }
    const resetToken = randomBytes(24).toString('hex');
    const prevPayload = challenge.payload_json ? (JSON.parse(challenge.payload_json) as Record<string, unknown>) : {};
    await runWrite(() => {
      stmt(`UPDATE otp_challenges SET payload_json = ?, expires_at = ? WHERE id = ?`)
        .run(JSON.stringify({ ...prevPayload, resetTokenHash: sha256(resetToken) }), nowSec + 600, challengeId);
    });
    res.json({ resetToken });
  });

  store.post('/auth/forgot-password/reset', authLimiter, verifyCsrf('STORE'), async (req, res) => {
    const challengeId = String(req.body?.challengeId || '');
    const resetToken = String(req.body?.resetToken || '');
    const password = String(req.body?.password || '');
    if (password.length < 8) {
      res.status(400).json({ error: 'Kata sandi baru minimal 8 karakter.' });
      return;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const challenge = queryOne<{ id: string; payload_json: string | null }>(
      `SELECT id, payload_json FROM otp_challenges WHERE id = ? AND purpose = 'forgot_password' AND expires_at > ?`,
      challengeId,
      nowSec,
    );
    const payload = challenge?.payload_json
      ? (JSON.parse(challenge.payload_json) as { customerId?: number; resetTokenHash?: string })
      : null;
    if (!challenge || !payload?.customerId || !payload.resetTokenHash || payload.resetTokenHash !== sha256(resetToken)) {
      res.status(400).json({ error: 'Sesi reset sandi kedaluwarsa atau tidak valid.' });
      return;
    }
    const nextHash = await hashPassword(password);
    await runTransaction(() => {
      stmt(`UPDATE customers SET password_hash = ?, updated_at = datetime('now') WHERE id = ?`).run(nextHash, payload.customerId!);
      stmt(`DELETE FROM sessions WHERE scope = 'STORE' AND subject_id = ?`).run(payload.customerId!);
      stmt('DELETE FROM otp_challenges WHERE id = ?').run(challengeId);
    });
    res.json({ reset: true });
  });

  store.post('/auth/logout', verifyCsrf('STORE'), (req, res) => {
    destroySession(req, res, 'STORE');
    res.json({ authenticated: false });
  });

  // Orders & Invoice
  store.get('/orders', requireStoreAuth, (req, res) => {
    const ids = queryAll<{ id: number }>(
      'SELECT id FROM store_orders WHERE customer_id = ? ORDER BY created_at DESC, id DESC',
      req.storeCustomer!.id,
    );
    res.json({ orders: ids.map((row) => getOrderWithItems(row.id)).filter(Boolean) });
  });

  store.post('/orders', requireStoreAuth, verifyCsrf('STORE'), async (req, res) => {
    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
    if (rawItems.length === 0) {
      res.status(400).json({ error: 'Keranjang belanja kosong.' });
      return;
    }
    const orderItems: Array<{
      productId: number;
      name: string;
      sku: string;
      unitPrice: number;
      quantity: number;
      lineTotal: number;
    }> = [];
    const promos = getActiveGlobalPromotions();
    let subtotal = 0;

    for (const raw of rawItems) {
      const productId = parsePositiveInt((raw as { productId?: unknown }).productId);
      const quantity = parsePositiveInt((raw as { quantity?: unknown }).quantity) ?? 1;
      if (!productId || quantity > 99) {
        res.status(400).json({ error: 'Item pesanan tidak valid.' });
        return;
      }
      const product = queryOne<ProductRow>(`${PRODUCT_SELECT_SQL} WHERE p.id = ? AND p.is_active = 1`, productId);
      if (!product) {
        res.status(404).json({ error: 'Salah satu produk tidak ditemukan.' });
        return;
      }
      const preview = attachPromotionPreview(product, promos).promotionPreview;
      const unitPrice = preview ? preview.discountedPrice : product.price;
      const lineTotal = unitPrice * quantity;
      subtotal += lineTotal;
      orderItems.push({ productId, name: product.name, sku: product.sku, unitPrice, quantity, lineTotal });
    }

    // Optional server-side voucher validation against SQLite promotions table
    const voucherCode = typeof req.body?.voucherCode === 'string' ? req.body.voucherCode.trim().toUpperCase() : '';
    let discountTotal = 0;
    let appliedPromotionName: string | null = null;
    let appliedPromotionCode: string | null = null;
    if (voucherCode) {
      const voucher = queryOne<{
        id: number;
        name: string;
        code: string;
        discount_type: string;
        discount_value: number;
        min_order_amount: number;
        max_discount: number | null;
      }>(
        `SELECT id, name, code, discount_type, discount_value, min_order_amount, max_discount
         FROM promotions
         WHERE type = 'VOUCHER' AND is_active = 1 AND upper(code) = ?
           AND (usage_limit IS NULL OR used_count < usage_limit)`,
        voucherCode,
      );
      if (voucher && subtotal >= voucher.min_order_amount) {
        const rawDiscount = voucher.discount_type === 'PERCENT'
          ? Math.round((subtotal * voucher.discount_value) / 100)
          : voucher.discount_value;
        discountTotal = Math.min(subtotal, voucher.max_discount ? Math.min(rawDiscount, voucher.max_discount) : rawDiscount);
        appliedPromotionName = voucher.name;
        appliedPromotionCode = voucher.code;
      }
    }
    const finalTotal = Math.max(0, subtotal - discountTotal);

    const orderNumber = `DL-${Date.now().toString(36).toUpperCase()}-${randomBytes(4).toString('hex').toUpperCase()}`;
    const orderId = await runTransaction(() => {
      const inserted = stmt(
        `INSERT INTO store_orders (
          order_number, customer_id, customer_name, customer_email, customer_whatsapp,
          subtotal, discount_total, total, promotion_name, promotion_code, status, payment_method, payment_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_PAYMENT', 'APIQRIS', 'PENDING')`,
      ).run(
        orderNumber,
        req.storeCustomer!.id,
        req.storeCustomer!.name,
        req.storeCustomer!.email,
        req.storeCustomer!.whatsapp,
        subtotal,
        discountTotal,
        finalTotal,
        appliedPromotionName,
        appliedPromotionCode,
      );
      const id = Number(inserted.lastInsertRowid);
      const insertItem = stmt(
        `INSERT INTO store_order_items (order_id, product_id, product_name, sku, product_type, unit_price, quantity, line_total)
         VALUES (?, ?, ?, ?, 'REUSABLE', ?, ?, ?)`,
      );
      for (const item of orderItems) {
        insertItem.run(id, item.productId, item.name, item.sku, item.unitPrice, item.quantity, item.lineTotal);
      }
      if (appliedPromotionCode) {
        stmt('UPDATE promotions SET used_count = used_count + 1 WHERE upper(code) = ?').run(appliedPromotionCode);
      }
      return id;
    });

    res.status(201).json({ order: getOrderWithItems(orderId) });
  });

  store.post('/orders/:orderNumber/invoice', requireStoreAuth, verifyCsrf('STORE'), async (req, res) => {
    const orderNumber = String(req.params.orderNumber || '');
    const order = queryOne<{
      id: number;
      order_number: string;
      total: number;
      customer_whatsapp: string;
      payment_status: string;
      apiqris_invoice_id: string | null;
      apiqris_qr_string: string | null;
      apiqris_qr_image_url: string | null;
      apiqris_unique_code: number | null;
      apiqris_total_amount: number | null;
      payment_expires_at: string | null;
      paid_at: string | null;
    }>(
      'SELECT * FROM store_orders WHERE order_number = ? AND customer_id = ?',
      orderNumber,
      req.storeCustomer!.id,
    );
    if (!order) {
      res.status(404).json({ error: 'Pesanan tidak ditemukan.' });
      return;
    }
    if (order.apiqris_invoice_id) {
      res.json({
        invoice: {
          orderNumber: order.order_number,
          amount: order.total,
          id: order.apiqris_invoice_id,
          qrisString: order.apiqris_qr_string,
          qrImageUrl: order.apiqris_qr_image_url,
          uniqueCode: order.apiqris_unique_code,
          totalAmount: order.apiqris_total_amount,
          status: order.payment_status,
          expiresAt: order.payment_expires_at,
          paidAt: order.paid_at,
        },
      });
      return;
    }
    const integration = queryOne<{ credentials_ciphertext: string; callback_url: string }>(
      `SELECT credentials_ciphertext, callback_url FROM payment_integrations WHERE provider = 'APIQRIS'`,
    );
    if (!integration) {
      res.status(503).json({ error: 'Integrasi pembayaran APIQris belum dikonfigurasi oleh admin.' });
      return;
    }
    try {
      const creds = decryptApiQrisCredentials(integration.credentials_ciphertext);
      const client = createApiQrisClient(creds.apiKey);
      const invoice = await client.createInvoice({
        amount: Math.max(1000, order.total),
        orderId: order.order_number,
        callbackUrl: integration.callback_url,
        customerWhatsapp: order.customer_whatsapp,
      });
      await runWrite(() => {
        stmt(
          `UPDATE store_orders SET apiqris_invoice_id = ?, apiqris_qr_string = ?, apiqris_qr_image_url = ?, apiqris_unique_code = ?, apiqris_total_amount = ?, payment_expires_at = ?, updated_at = datetime('now') WHERE id = ?`,
        ).run(
          invoice.id,
          invoice.qrisString,
          invoice.qrImageUrl,
          invoice.uniqueCode,
          invoice.totalAmount,
          invoice.expiresAt,
          order.id,
        );
      });
      res.json({
        invoice: {
          orderNumber: order.order_number,
          amount: invoice.amount,
          id: invoice.id,
          qrisString: invoice.qrisString,
          qrImageUrl: invoice.qrImageUrl,
          uniqueCode: invoice.uniqueCode,
          totalAmount: invoice.totalAmount,
          status: invoice.status.toUpperCase(),
          expiresAt: invoice.expiresAt,
          paidAt: invoice.paidAt ?? null,
        },
      });
    } catch (error) {
      res.status(502).json({ error: errorMessage(error, 'Gagal membuat invoice pembayaran.') });
    }
  });

  // Secure digital product download for verified PAID orders only
  store.get('/orders/:orderNumber/items/:productId/download', requireStoreAuth, async (req, res) => {
    const orderNumber = String(req.params.orderNumber || '').trim();
    const productId = Number.parseInt(String(req.params.productId || ''), 10);
    if (!orderNumber || !Number.isInteger(productId) || productId <= 0) {
      res.status(400).json({ error: 'Parameter unduhan tidak valid.' });
      return;
    }
    const row = queryOne<{
      payment_status: string;
      file_key: string | null;
      file_name: string | null;
      product_name: string;
    }>(
      `SELECT o.payment_status, p.file_key, p.file_name, oi.product_name
       FROM store_orders o
       JOIN store_order_items oi ON oi.order_id = o.id
       LEFT JOIN products p ON p.id = oi.product_id
       WHERE o.order_number = ? AND o.customer_id = ? AND oi.product_id = ?
       LIMIT 1`,
      orderNumber,
      req.storeCustomer!.id,
      productId,
    );
    if (!row) {
      res.status(404).json({ error: 'Item pesanan tidak ditemukan.' });
      return;
    }
    if (row.payment_status !== 'PAID') {
      res.status(403).json({ error: 'Berkas hanya dapat diunduh setelah pesanan lunas.' });
      return;
    }
    if (!row.file_key) {
      res.status(404).json({ error: 'Berkas produk belum tersedia.' });
      return;
    }
    const filePath = resolveBucketPath('products/files', row.file_key);
    if (!filePath) {
      res.status(404).json({ error: 'Berkas produk tidak valid.' });
      return;
    }
    try {
      const stat = await fsp.stat(filePath);
      if (!stat.isFile()) {
        res.status(404).json({ error: 'Berkas produk tidak ditemukan.' });
        return;
      }
      const ext = path.extname(row.file_key).toLowerCase();
      const mimeMap: Record<string, string> = {
        '.zip': 'application/zip',
        '.rar': 'application/vnd.rar',
        '.pdf': 'application/pdf',
        '.epub': 'application/epub+zip',
      };
      const downloadName = sanitizeOriginalName(row.file_name || `${row.product_name}${ext}`, `produk${ext}`)
        .replace(/["\r\n]/g, '');
      res.setHeader('Content-Type', mimeMap[ext] || 'application/octet-stream');
      res.setHeader('Content-Length', String(stat.size));
      res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      const stream = fs.createReadStream(filePath);
      stream.on('error', () => {
        if (!res.headersSent) res.status(500).json({ error: 'Gagal membaca berkas produk.' });
        else res.destroy();
      });
      stream.pipe(res);
    } catch {
      res.status(404).json({ error: 'Berkas produk tidak ditemukan di penyimpanan.' });
    }
  });

  router.use('/api/v1/store', store);

  // Clean JSON 404 for unknown API paths (never return HTML)
  router.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Endpoint API tidak ditemukan.' });
  });

  return router;
}
