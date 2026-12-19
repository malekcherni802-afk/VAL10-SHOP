'use strict';

require('dotenv').config();

const express = require('express');
const mongoose = require('mongoose');
const path = require('path');
const crypto = require('crypto');
const webpush = require('web-push');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const PORT = Number(process.env.PORT) || 10000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY_SIZE = '15mb';
const MAX_IMAGE_LENGTH = 10 * 1024 * 1024;
const ORDER_RATE_WINDOW_MS = 10 * 60 * 1000;
const ORDER_RATE_MAX = 10;
const orderRateBuckets = new Map();

// SECURITY HEADERS

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');

  if (
    req.path === '/admin' ||
    req.path.startsWith('/admin/') ||
    req.path === '/admin.html'
  ) {
    res.setHeader(
      'Cache-Control',
      'no-store, no-cache, must-revalidate, private'
    );
    res.setHeader('Pragma', 'no-cache');
  }

  if (req.secure) {
    res.setHeader(
      'Strict-Transport-Security',
      'max-age=31536000; includeSubDomains'
    );
  }

  next();
});

app.use(express.json({
  limit: MAX_BODY_SIZE,
  strict: true
}));

app.use(express.urlencoded({
  extended: false,
  limit: '32kb'
}));

// ADMIN AUTHENTICATION

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));

  return left.length === right.length &&
    crypto.timingSafeEqual(left, right);
}

function requireAdminAuth(req, res, next) {
  const configuredUser = process.env.ADMIN_USER;
  const configuredPass = process.env.ADMIN_PASS;
  const header = req.get('authorization') || '';

  if (
    !configuredUser ||
    !configuredPass ||
    !header.startsWith('Basic ')
  ) {
    res.set(
      'WWW-Authenticate',
      'Basic realm="VAL10 Admin", charset="UTF-8"'
    );

    return res.status(401).send(
      'Authentication required.'
    );
  }

  let decoded = '';

  try {
    decoded = Buffer.from(
      header.slice(6),
      'base64'
    ).toString('utf8');
  } catch (_) {
    decoded = '';
  }

  const separator = decoded.indexOf(':');

  if (separator < 1) {
    res.set(
      'WWW-Authenticate',
      'Basic realm="VAL10 Admin", charset="UTF-8"'
    );

    return res.status(401).send(
      'Authentication required.'
    );
  }

  const user = decoded.slice(0, separator);
  const pass = decoded.slice(separator + 1);

  if (
    safeEqual(user, configuredUser) &&
    safeEqual(pass, configuredPass)
  ) {
    return next();
  }

  res.set(
    'WWW-Authenticate',
    'Basic realm="VAL10 Admin", charset="UTF-8"'
  );

  return res.status(401).send('Invalid credentials.');
}

function requireSameOrigin(req, res, next) {
  const origin = req.get('origin');

  if (!origin) {
    return res.status(403).json({
      error: 'Origin check failed.'
    });
  }

  try {
    const parsed = new URL(origin);

    if (parsed.host !== req.get('host')) {
      return res.status(403).json({
        error: 'Cross-origin request blocked.'
      });
    }

    if (IS_PRODUCTION && parsed.protocol !== 'https:') {
      return res.status(403).json({
        error: 'HTTPS is required.'
      });
    }

    return next();

  } catch (_) {
    return res.status(403).json({
      error: 'Invalid request origin.'
    });
  }
}

function requireValidObjectId(id, res) {
  if (!mongoose.isValidObjectId(id)) {
    res.status(400).json({
      error: 'Invalid record ID.'
    });

    return false;
  }

  return true;
}

// VALIDATION HELPERS

function escHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function cleanText(
  value,
  field,
  maxLength,
  required = false
) {
  if (typeof value !== 'string') {
    throw new Error(`${field} must be text.`);
  }

  const cleaned = value.trim();

  if (required && !cleaned) {
    throw new Error(`${field} is required.`);
  }

  if (cleaned.length > maxLength) {
    throw new Error(`${field} is too long.`);
  }

  if (
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(cleaned)
  ) {
    throw new Error(
      `${field} contains invalid characters.`
    );
  }

  return cleaned;
}

function cleanImageSource(value, field = 'Image') {
  if (value == null || value === '') return '';

  if (
    typeof value !== 'string' ||
    value.length > MAX_IMAGE_LENGTH
  ) {
    throw new Error(
      `${field} is too large or invalid.`
    );
  }

  const trimmed = value.trim();

  const validDataImage =
    /^data:image\/(png|jpe?g|webp|gif);base64,[a-z0-9+/=]+$/i
      .test(trimmed);

  let validHttps = false;

  if (/^https:\/\//i.test(trimmed)) {
    try {
      validHttps =
        new URL(trimmed).protocol === 'https:';
    } catch (_) {
      validHttps = false;
    }
  }

  const validLocal =
    trimmed.startsWith('/') &&
    !trimmed.startsWith('//') &&
    !trimmed.includes('\\') &&
    !/["'<>\s]/.test(trimmed);

  if (!validDataImage && !validHttps && !validLocal) {
    throw new Error(
      `${field} must be an HTTPS URL, a local path, or a supported image data URL.`
    );
  }

  return validHttps
    ? new URL(trimmed).toString()
    : trimmed;
}

function cleanLink(value) {
  if (value == null || value === '') return '/';

  const link = cleanText(
    String(value),
    'Banner link',
    1000,
    false
  );

  if (
    link.startsWith('/') &&
    !link.startsWith('//') &&
    !link.includes('\\')
  ) {
    return link;
  }

  if (link.startsWith('#')) return link;

  try {
    const parsed = new URL(link);

    if (parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch (_) {
    // Invalid URL.
  }

  throw new Error(
    'Banner links must be local paths, page anchors, or HTTPS URLs.'
  );
}

function normalizeSizes(sizes) {
  if (!Array.isArray(sizes)) return [];

  return sizes.map(item => {
    if (typeof item === 'string') {
      return {
        size: item.trim(),
        stock: 1
      };
    }

    if (!item || typeof item !== 'object') {
      return null;
    }

    return {
      size: String(item.size || '').trim(),
      stock: Number(item.stock) || 0
    };

  }).filter(item => item && item.size);
}

// PROMOTION PRICE ENGINE

function effectiveProductPrice(product) {
  const base = Number(product.price);
  const sale = Number(product.salePrice);

  return Number.isFinite(sale) &&
    sale > 0 &&
    sale < base
      ? sale
      : base;
}

function sanitizeProductPayload(body) {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body)
  ) {
    throw new Error('Invalid product payload.');
  }

  const name = cleanText(
    body.name,
    'Product name',
    120,
    true
  );

  const price = Number(body.price);

  if (
    !Number.isFinite(price) ||
    price <= 0 ||
    price > 10000000
  ) {
    throw new Error(
      'Price must be a positive valid amount.'
    );
  }

  const salePrice =
    body.salePrice == null || body.salePrice === ''
      ? null
      : Number(body.salePrice);

  if (
    salePrice !== null &&
    (
      !Number.isFinite(salePrice) ||
      salePrice < 0.001 ||
      salePrice >= price ||
      Math.abs(
        salePrice * 1000 -
        Math.round(salePrice * 1000)
      ) > 0.00001
    )
  ) {
    throw new Error(
      'Sale price must be positive, below the regular price, and have at most 3 decimal places.'
    );
  }

  const sizesInput =
    body.sizes == null ? [] : body.sizes;

  const colorsInput =
    body.colors == null ? [] : body.colors;

  const imagesInput =
    body.images == null ? [] : body.images;

  if (
    !Array.isArray(sizesInput) ||
    sizesInput.length > 40
  ) {
    throw new Error('Invalid product sizes.');
  }

  if (
    !Array.isArray(colorsInput) ||
    colorsInput.length > 30
  ) {
    throw new Error('Invalid product colors.');
  }

  if (
    !Array.isArray(imagesInput) ||
    imagesInput.length > 30
  ) {
    throw new Error('Invalid product images.');
  }

  const sizes = normalizeSizes(sizesInput).map(item => {
    const size = cleanText(
      item.size,
      'Size',
      24,
      true
    );

    const stock = Number(item.stock);

    if (
      !Number.isInteger(stock) ||
      stock < 0 ||
      stock > 100000
    ) {
      throw new Error(
        `Invalid stock for size ${size}.`
      );
    }

    return { size, stock };
  });

  const colors = colorsInput.map((color, index) => {
    if (!color || typeof color !== 'object') {
      throw new Error(
        `Invalid color variant #${index + 1}.`
      );
    }

    const colorName = cleanText(
      color.name,
      `Color #${index + 1} name`,
      50,
      true
    );

    const hex = cleanText(
      color.hex,
      `Color #${index + 1} hex`,
      7,
      true
    );

    const stock = Number(color.stock);

    if (!/^#[0-9a-fA-F]{6}$/.test(hex)) {
      throw new Error(
        `Color #${index + 1} has an invalid hex code.`
      );
    }

    if (
      !Number.isInteger(stock) ||
      stock < 0 ||
      stock > 100000
    ) {
      throw new Error(
        `Color #${index + 1} has invalid stock.`
      );
    }

    return {
      name: colorName,
      hex,
      image: cleanImageSource(
        color.image,
        `Color #${index + 1} image`
      ),
      stock
    };
  });

  const images = imagesInput.map((image, index) =>
    cleanImageSource(
      image,
      `Product image #${index + 1}`
    )
  ).filter(Boolean);

  return {
    name,
    price,
    salePrice,

    category: cleanText(
      body.category == null
        ? 'Underground'
        : String(body.category),
      'Category',
      80,
      false
    ) || 'Underground',

    description: cleanText(
      body.description == null
        ? ''
        : String(body.description),
      'Description',
      5000,
      false
    ),

    sizes,
    colors,
    images
  };
}

function productToPublic(product) {
  const obj = product.toObject
    ? product.toObject()
    : { ...product };

  obj.sizes = normalizeSizes(obj.sizes);

  obj.images = Array.isArray(obj.images)
    ? obj.images.map(image => {
        try {
          return cleanImageSource(
            image,
            'Product image'
          );
        } catch (_) {
          return '';
        }
      }).filter(Boolean)
    : [];

  obj.colors = Array.isArray(obj.colors)
    ? obj.colors.map(color => {
        let safeImage = '';

        try {
          safeImage = cleanImageSource(
            color.image,
            'Color image'
          );
        } catch (_) {
          // Hide invalid legacy image URLs.
        }

        return {
          ...color,
          image: safeImage,
          availability:
            Number(color.stock) > 0
              ? 'In Stock'
              : 'Sold Out'
        };
      })
    : [];

  const sizeAvailable = obj.sizes.length
    ? obj.sizes.some(size => size.stock > 0)
    : true;

  const colorAvailable = obj.colors.length
    ? obj.colors.some(color => color.stock > 0)
    : true;

  obj.hasStock = sizeAvailable && colorAvailable;

  obj.effectivePrice = effectiveProductPrice(obj);

  obj.salePrice =
    obj.effectivePrice < obj.price
      ? obj.effectivePrice
      : null;

  return obj;
}

// PAGINATION AND RATE LIMITING

function parsePagination(query, defaultLimit) {
  const rawPage = Number.parseInt(query.page, 10);
  const rawLimit = Number.parseInt(query.limit, 10);

  const page =
    Number.isInteger(rawPage) && rawPage > 0
      ? Math.min(rawPage, 100000)
      : 1;

  const limit =
    Number.isInteger(rawLimit) && rawLimit > 0
      ? Math.min(rawLimit, 500)
      : defaultLimit;

  return {
    page,
    limit,
    skip: (page - 1) * limit
  };
}

function rateLimitOrders(req, res, next) {
  const now = Date.now();

  const key =
    req.ip ||
    req.socket.remoteAddress ||
    'unknown';

  let bucket = orderRateBuckets.get(key);

  if (!bucket || now >= bucket.resetAt) {
    bucket = {
      count: 0,
      resetAt: now + ORDER_RATE_WINDOW_MS
    };

    orderRateBuckets.set(key, bucket);
  }

  bucket.count += 1;

  if (bucket.count > ORDER_RATE_MAX) {
    res.setHeader(
      'Retry-After',
      String(
        Math.ceil((bucket.resetAt - now) / 1000)
      )
    );

    return res.status(429).json({
      error: 'Too many order attempts. Please try again shortly.'
    });
  }

  return next();
}

setInterval(() => {
  const now = Date.now();

  for (const [key, bucket] of orderRateBuckets) {
    if (now >= bucket.resetAt) {
      orderRateBuckets.delete(key);
    }
  }
}, 5 * 60 * 1000).unref();

// PROTECTED ADMIN ROUTES

app.use('/admin', requireAdminAuth);

app.get('/admin.html', requireAdminAuth, (req, res) => {
  res.setHeader(
    'Cache-Control',
    'no-store, no-cache, must-revalidate, private'
  );

  res.sendFile(path.join(PUBLIC_DIR, 'admin.html'));
});

app.get('/admin', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'admin.html'));
});

// DATABASE CONNECTION

const DB_URL = process.env.MONGODB_URI;

if (!DB_URL) {
  console.error(
    'MONGODB_URI is missing. Add it in Render → Environment.'
  );

  process.exit(1);
}

if (
  !process.env.ADMIN_USER ||
  !process.env.ADMIN_PASS ||
  process.env.ADMIN_PASS.length < 16
) {
  console.error(
    'ADMIN_USER and a strong ADMIN_PASS (at least 16 characters) are required.'
  );

  process.exit(1);
}

mongoose.connect(DB_URL, {
  serverSelectionTimeoutMS: 15000
})
.then(async () => {
  console.log(
    `MongoDB connected: ${mongoose.connection.name}`
  );

  try {
    const legacyDocs = await Product.find({
      sizes: {
        $elemMatch: {
          $type: 'string'
        }
      }
    });

    for (const doc of legacyDocs) {
      doc.sizes = normalizeSizes(doc.sizes);
      await doc.save();
    }

    if (legacyDocs.length) {
      console.log(
        `Migrated legacy sizes on ${legacyDocs.length} product(s).`
      );
    }

  } catch (migrationError) {
    console.error(
      'Legacy size migration failed:',
      migrationError.message
    );
  }
})
.then(() => {
  app.listen(PORT, () => {
    // Prime the storefront once, outside the critical startup path.
    listProducts(1, 100, 0).then(async ({ products }) => {
      for (const p of products.slice(0, 6)) {
        const src = p.colors.find(c => c.stock > 0)?.image || p.images[0];
        const match = src?.match(/^\/media\/[a-f0-9]{24}\/(gallery|color)\/(\d+)/);
        if (!match) continue;
        const set = await photosFor(String(p._id), false);
        const file = set?.files.get(match[1] + match[2]);
        if (file) await preview(file, false);
      }
    }).catch(err => console.warn('Catalog warm-up failed', err.name, err.code));
    getSlides().then(({ slides }) => {
      const ref = slides[0]?.imageUrl.match(/^\/media\/([a-f0-9]{24})\//);
      if (ref) return photosFor(ref[1], true);
    }).catch(err => console.warn('Banner warm-up failed', err.name, err.code));
    console.log(
      `VAL10 storefront listening on port ${PORT}.`
    );

    console.log(
      'Admin panel: /admin (HTTP Basic Auth protected).'
    );
  });
})
.catch(error => {
  console.error(
    'MongoDB connection failed:',
    error.message
  );

  process.exit(1);
});

// PRODUCT DATABASE SCHEMA

const colorVariantSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true,
    maxlength: 50
  },

  hex: {
    type: String,
    required: true,
    match: /^#[0-9a-fA-F]{6}$/
  },

  image: {
    type: String,
    default: ''
  },

  stock: {
    type: Number,
    required: true,
    min: 0,
    max: 100000,
    default: 0
  }
}, {
  _id: false,
  strict: true
});

const productSchema = new mongoose.Schema({
  photoRevision: { type: Number, default: 1 },
  name: {
    type: String,
    required: true,
    trim: true,
    maxlength: 120
  },

  price: {
    type: Number,
    required: true,
    min: 0.001,
    max: 10000000
  },

  salePrice: {
    type: Number,
    default: null,
    min: 0.001
  },

  description: {
    type: String,
    default: '',
    maxlength: 5000
  },

  sizes: {
    type: [mongoose.Schema.Types.Mixed],
    default: []
  },

  category: {
    type: String,
    default: 'Underground',
    maxlength: 80
  },

  colors: {
    type: [colorVariantSchema],
    default: []
  },

  images: {
    type: [String],
    default: []
  },

  createdAt: {
    type: Date,
    default: Date.now
  }
}, {
  strict: true,
  versionKey: false
});

// ORDER SCHEMA

const orderSchema = new mongoose.Schema({
  customerName: {
    type: String,
    required: true,
    trim: true,
    maxlength: 100
  },

  customerPhone: {
    type: String,
    required: true,
    trim: true,
    maxlength: 16
  },

  customerAddress: {
    type: String,
    required: true,
    trim: true,
    maxlength: 500
  },

  productId: {
    type: String,
    required: true
  },

  colorIndex: {
    type: Number,
    default: -1
  },

  productName: {
    type: String,
    required: true,
    maxlength: 120
  },

  size: {
    type: String,
    required: true,
    maxlength: 24
  },

  colorName: {
    type: String,
    default: '',
    maxlength: 50
  },

  totalPrice: {
    type: Number,
    required: true,
    min: 0.001
  },

  status: {
    type: String,
    enum: [
      'Pending',
      'Confirmed',
      'Shipped',
      'Delivered',
      'Cancelled'
    ],
    default: 'Pending'
  },

  stockTracked: {
    type: Boolean,
    default: false
  },

  stockReserved: {
    type: Boolean,
    default: false
  },

  createdAt: {
    type: Date,
    default: Date.now
  }
}, {
  strict: true,
  versionKey: false
});

// BANNER SCHEMA

const slideSchema = new mongoose.Schema({
  imageUrl: {
    type: String,
    required: true
  },

  linkUrl: {
    type: String,
    default: '/'
  },

  caption: {
    type: String,
    default: '',
    maxlength: 240
  }
}, {
  _id: false,
  strict: true
});

const bannerSchema = new mongoose.Schema({
  slides: {
    type: [slideSchema],
    default: []
  },

  updatedAt: {
    type: Date,
    default: Date.now
  }
}, {
  strict: true,
  versionKey: false
});

// PUSH NOTIFICATIONS SCHEMA

const pushSubscriptionSchema = new mongoose.Schema({
  endpoint: {
    type: String,
    required: true,
    unique: true
  },

  keys: {
    p256dh: {
      type: String,
      required: true
    },

    auth: {
      type: String,
      required: true
    }
  },

  userAgent: {
    type: String,
    default: '',
    maxlength: 500
  },

  createdAt: {
    type: Date,
    default: Date.now
  },

  updatedAt: {
    type: Date,
    default: Date.now
  }
}, {
  strict: true,
  versionKey: false
});

const Product = mongoose.model(
  'Product',
  productSchema
);

const Order = mongoose.model(
  'Order',
  orderSchema
);

const Banner = mongoose.model(
  'Banner',
  bannerSchema
);

const PushSubscription = mongoose.model(
  'PushSubscription',
  pushSubscriptionSchema
);

// INVENTORY MANAGEMENT

async function adjustInventoryForOrder(
  order,
  direction,
  session
) {
  if (!order.stockTracked) return true;

  const product = await Product
    .findById(order.productId)
    .session(session);

  if (!product) return false;

  const sizes = normalizeSizes(product.sizes);
  const colors = product.colors || [];

  let sizeIndex = -1;

  const colorIndex = Number(order.colorIndex);

  if (sizes.length) {
    sizeIndex = sizes.findIndex(
      item => item.size === order.size
    );

    if (sizeIndex < 0) return false;

    if (
      direction < 0 &&
      sizes[sizeIndex].stock <= 0
    ) {
      const error = new Error(
        'There is no remaining stock for this size.'
      );

      error.statusCode = 409;
      throw error;
    }
  }

  let currentColorStock = 0;

  if (colorIndex >= 0) {
    if (
      !colors[colorIndex] ||
      (
        order.colorName &&
        colors[colorIndex].name !== order.colorName
      )
    ) {
      return false;
    }

    currentColorStock =
      Number(colors[colorIndex].stock) || 0;

    if (direction < 0 && currentColorStock <= 0) {
      const error = new Error(
        'There is no remaining stock for this colour.'
      );

      error.statusCode = 409;
      throw error;
    }
  }

  if (sizeIndex >= 0) {
    sizes[sizeIndex].stock += direction;

    product.sizes = sizes;
    product.markModified('sizes');
  }

  if (colorIndex >= 0) {
    colors[colorIndex].stock =
      currentColorStock + direction;
  }

  await product.save({ session });

  return true;
}

// WEB PUSH CONFIGURATION

const VAPID_PUBLIC_KEY =
  process.env.VAPID_PUBLIC_KEY || '';

const VAPID_PRIVATE_KEY =
  process.env.VAPID_PRIVATE_KEY || '';

const VAPID_SUBJECT =
  process.env.VAPID_SUBJECT || '';

let pushConfigured = false;

if (
  VAPID_PUBLIC_KEY &&
  VAPID_PRIVATE_KEY &&
  VAPID_SUBJECT.startsWith('mailto:')
) {
  try {
    webpush.setVapidDetails(
      VAPID_SUBJECT,
      VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY
    );

    pushConfigured = true;

    console.log('Web Push configured.');

  } catch (error) {
    console.error(
      'Web Push configuration error:',
      error.message
    );
  }

} else {
  console.log(
    'Web Push not configured; add VAPID keys and a mailto: subject to Render.'
  );
}

async function sendNewOrderPush(order) {
  if (!pushConfigured) return;

  try {
    const subscriptions =
      await PushSubscription.find().lean();

    if (!subscriptions.length) return;

    const orderId = String(order._id);
    const shortId = orderId.slice(-6).toUpperCase();

    const payload = JSON.stringify({
      title: 'VAL10 — New Order',

      body:
        `Order #${shortId} · ${order.productName} · ${order.totalPrice} TND`,

      icon: '/icons/valio-192.png',
      badge: '/icons/valio-96.png',

      tag: `val10-order-${orderId}`,

      orderId,

      url:
        `/admin?section=orders&orderId=${encodeURIComponent(orderId)}`
    });

    const results = await Promise.allSettled(
      subscriptions.map(async saved => {
        try {
          await webpush.sendNotification(
            {
              endpoint: saved.endpoint,
              keys: saved.keys
            },
            payload,
            {
              TTL: 86400,
              urgency: 'high'
            }
          );

        } catch (error) {
          if (
            error.statusCode === 404 ||
            error.statusCode === 410
          ) {
            await PushSubscription.deleteOne({
              _id: saved._id
            });
          }

          throw error;
        }
      })
    );

    const failed = results.filter(
      result => result.status === 'rejected'
    ).length;

    if (failed) {
      console.warn(
        `Web Push delivery failed for ${failed}/${subscriptions.length} device(s).`
      );
    }

  } catch (error) {
    console.error(
      'Web Push delivery error:',
      error.message
    );
  }
}

// Public catalog: project embedded photos to short references on MongoDB.
// Admin editing continues to use the original full documents.
app.get('/health', (_req, res) => {
  const ready = mongoose.connection.readyState === 1;
  res.set('Cache-Control', 'no-store').status(ready ? 200 : 503).type('text').send(ready ? 'ok' : 'offline');
});

const catalog = new Map();
const photoSets = new Map();
let photoBytes = 0;
const photoLimit = 48 * 1024 * 1024;
function remember(key, read) {
  let entry = catalog.get(key);
  if (entry && Date.now() < entry.until) return entry.value;
  entry = { until: Infinity };
  entry.value = Promise.resolve().then(read).then(data => {
    entry.until = Date.now() + 20000;
    return data;
  }).catch(err => {
    if (catalog.get(key) === entry) catalog.delete(key);
    throw err;
  });
  if (catalog.size >= 128) catalog.delete(catalog.keys().next().value);
  catalog.set(key, entry);
  return entry.value;
}
function discardPhotos(key) {
  const item = photoSets.get(key);
  if (item) photoBytes -= item.bytes;
  photoSets.delete(key);
}
app.use((req, res, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
      (req.path.startsWith('/admin/api/') || req.path === '/api/orders')) {
    res.once('finish', () => {
      if (res.statusCode >= 400) return;
      catalog.clear();
      if (req.path.startsWith('/admin/api/banner') ||
          (req.method === 'PUT' || req.method === 'DELETE') && req.path.startsWith('/admin/api/products')) {
        photoSets.clear();
        photoBytes = 0;
      }
    });
  }
  next();
});

// Keep remote and local URLs. Replace only data URLs before leaving MongoDB.
function refFor(field) {
  return { $cond: [
    { $regexMatch: { input: { $ifNull: [field, ''] }, regex: '^data:image/', options: 'i' } },
    '@photo', field
  ] };
}
const compactProduct = {
  $project: {
    name: 1, price: 1, salePrice: 1, category: 1, description: 1,
    sizes: 1, createdAt: 1, photoRevision: 1,
    images: { $map: { input: { $ifNull: ['$images', []] }, as: 'img', in: refFor('$$img') } },
    colors: { $map: { input: { $ifNull: ['$colors', []] }, as: 'color',
      in: { name: '$$color.name', hex: '$$color.hex', stock: '$$color.stock', image: refFor('$$color.image') }
    } }
  }
};
function imageRef(src, id, kind, i, version) {
  if (src !== '@photo') return src;
  return '/media/' + id + '/' + kind + '/' + i + '?v=' + encodeURIComponent(version || 1);
}
function withPhotoLinks(p) {
  const { photoRevision, ...item } = p;
  item.images = (p.images || []).map((src, i) => imageRef(src, p._id, 'gallery', i, photoRevision));
  item.colors = (p.colors || []).map((c, i) => ({
    ...c, image: imageRef(c.image, p._id, 'color', i, photoRevision)
  }));
  return productToPublic(item);
}
function present(p) {
  const product = withPhotoLinks(p);
  // Public clients need availability only. Admin and checkout retain exact quantities.
  for (const variant of [...product.sizes, ...product.colors]) {
    variant.stock = Number(variant.stock > 0);
  }
  return product;
}
async function listProducts(page, limit, skip) {
  return remember('list:' + page + ':' + limit, async () => {
    const [rows, total] = await Promise.all([
      Product.aggregate([{ $sort: { createdAt: -1, _id: -1 } }, { $skip: skip },
        { $limit: limit }, compactProduct]).option({ maxTimeMS: 8000 }),
      Product.countDocuments().maxTimeMS(8000)
    ]);
    const cardUrl = src => src?.startsWith('/media/') && src.includes('?v=') ? src + '&view=card' : src;
    const products = rows.map(present).map(p => ({
      ...p, images: p.images.map(cardUrl),
      colors: p.colors.map(c => ({ ...c, image: cardUrl(c.image) }))
    }));
    return { products, total, page, limit };
  });
}
function getPiece(id) {
  return remember('piece:' + id, async () => {
    const [p] = await Product.aggregate([{ $match: { _id: new mongoose.Types.ObjectId(id) } },
      compactProduct]).option({ maxTimeMS: 8000 });
    return p ? present(p) : null;
  });
}
function getSlides() {
  return remember('banner', async () => {
    const [banner] = await Banner.aggregate([
      { $sort: { updatedAt: -1 } }, { $limit: 1 },
      { $project: { updatedAt: 1, slides: { $map: { input: '$slides', as: 's',
        in: { imageUrl: refFor('$$s.imageUrl'), linkUrl: '$$s.linkUrl', caption: '$$s.caption' }
      } } } }
    ]).option({ maxTimeMS: 8000 });
    const slides = (banner?.slides || []).flatMap((s, i) => {
      try {
        const url = imageRef(s.imageUrl, banner._id, 'slide', i, Number(banner.updatedAt));
        return [{ imageUrl: cleanImageSource(url), linkUrl: cleanLink(s.linkUrl),
          caption: String(s.caption || '').slice(0, 240) }];
      } catch { return []; }
    });
    return { slides };
  });
}
function sendCatalog(label, read) {
  return async (req, res) => {
    const start = Date.now();
    try {
      const data = await read(req);
      const ms = Date.now() - start;
      res.set('Server-Timing', 'catalog;dur=' + ms);
      res.set('Cache-Control', 'no-cache');
      if (ms > 1000) console.log('Slow catalog read', label, ms, 'ms');
      if (!data) return res.status(404).json({ error: 'Product not found.' });
      res.json(data);
    } catch (err) {
      console.error('Catalog read failed', label, err.name, err.code);
      res.status(503).json({ error: 'Shop unavailable. Please retry.' });
    }
  };
}
app.get('/api/products', sendCatalog('products', req => {
  const { page, limit, skip } = parsePagination(req.query, 100);
  return listProducts(page, limit, skip);
}));
app.get('/api/products/:id', (req, res, next) => {
  if (requireValidObjectId(req.params.id, res)) next();
}, sendCatalog('product', req => getPiece(req.params.id)));
app.get('/api/banner', sendCatalog('banner', getSlides));

// Share one read across simultaneous thumbnails and the full-size gallery.
async function photosFor(id, banner) {
  const key = (banner ? 'banner:' : 'product:') + id;
  const prior = photoSets.get(key);
  if (prior && prior.until > Date.now()) return prior.value;
  discardPhotos(key);
  const item = { bytes: 0, until: Infinity };
  const started = Date.now();
  item.value = (async () => {
    const doc = banner
      ? await Banner.findById(id).select('slides.imageUrl updatedAt').lean()
      : await Product.findById(id).select('images colors.image photoRevision').lean();
    if (!doc) return null;
    const files = new Map();
    const add = (kind, src, i) => {
      if (typeof src !== 'string' || !/^data:image\//i.test(src)) return;
      const match = /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.exec(src);
      if (!match || src.length > MAX_IMAGE_LENGTH) return;
      const type = match[1].toLowerCase();
      const body = Buffer.from(src.slice(match[0].length), 'base64');
      if (!body.length) return;
      files.set(kind + i, { body, type: type === 'jpg' ? 'jpeg' : type });
    };
    (doc.images || []).forEach((src, i) => add('gallery', src, i));
    (doc.colors || []).forEach((c, i) => add('color', c.image, i));
    (doc.slides || []).forEach((s, i) => add('slide', s.imageUrl, i));
    const version = String((banner ? Number(doc.updatedAt) : doc.photoRevision) || 1);
    return { files, version };
  })().then(set => {
    if (photoSets.get(key) === item) {
      if (!set) discardPhotos(key);
      else {
        for (const file of set.files.values()) item.bytes += file.body.length;
        photoBytes += item.bytes;
        item.until = Date.now() + 1800000;
        while (photoBytes > photoLimit || photoSets.size > 128) discardPhotos(photoSets.keys().next().value);
      }
    }
    console.log('Media read', banner ? 'banner' : 'product', Date.now() - started, 'ms', item.bytes, 'bytes');
    return set;
  }).catch(err => {
    if (photoSets.get(key) === item) discardPhotos(key);
    throw err;
  });
  photoSets.set(key, item);
  return item.value;
}
// Only resize storefront cards and slides. Keep product zoom at its original resolution.
let sharp;
try {
  sharp = require('sharp');
  sharp.concurrency(1);
  sharp.cache({ memory: 8, files: 0, items: 16 });
} catch { console.warn('Using original media without previews'); }
function preview(file, slide) {
  if (!sharp || file.type === 'gif' || file.body.length < 12000) return file;
  if (!file.preview) {
    file.preview = sharp(file.body, { limitInputPixels: 16000000 })
      .rotate().resize({ width: slide ? 1280 : 640, withoutEnlargement: true })
      .webp({ quality: slide ? 81 : 79, effort: 2 }).toBuffer()
      .then(body => body.length < file.body.length ? { type: 'webp', body } : file)
      .catch(() => file);
  }
  return file.preview;
}
app.get('/media/:id/:kind/:index', async (req, res) => {
  const { id, kind, index } = req.params;
  if (!/^[a-f0-9]{24}$/.test(id) || !['gallery', 'color', 'slide'].includes(kind) ||
      !/^(?:[0-9]|[12][0-9])$/.test(index)) return res.sendStatus(404);
  try {
    const set = await photosFor(id, kind === 'slide');
    const file = set?.files.get(kind + index);
    if (!file) return res.sendStatus(404);
    res.set('Cache-Control', req.query.v === set.version ? 'public, max-age=86400' : 'no-cache');
    const output = kind === 'slide' || req.query.view === 'card'
      ? await preview(file, kind === 'slide') : file;
    res.type('image/' + output.type).send(output.body);
  } catch (err) {
    console.error('Media read failed', err.name);
    res.sendStatus(503);
  }
});

// STOREFRONT SETTINGS

app.get('/api/storefront-settings', (req, res) => {
  const externalUrl = value => {
    try {
      const url = new URL(String(value || ''));

      return url.protocol === 'https:'
        ? url.toString()
        : '';

    } catch (_) {
      return '';
    }
  };

  const email =
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
      process.env.STORE_CONTACT_EMAIL || ''
    )
      ? process.env.STORE_CONTACT_EMAIL
      : '';

  res.setHeader(
    'Cache-Control',
    'public, max-age=300'
  );

  res.json({
    instagram: externalUrl(
      process.env.STORE_INSTAGRAM_URL
    ),

    tiktok: externalUrl(
      process.env.STORE_TIKTOK_URL
    ),

    contactEmail: email
  });
});

// PUBLIC ORDER CONFIRMATION

app.get('/api/orders/:id', async (req, res) => {
  if (!requireValidObjectId(req.params.id, res)) {
    return;
  }

  try {
    const order = await Order.findById(req.params.id)
      .select(
        '_id productName size colorName totalPrice createdAt'
      )
      .lean();

    if (!order) {
      return res.status(404).json({
        error: 'Order not found.'
      });
    }

    res.json(order);

  } catch (error) {
    console.error(
      'GET confirmation order failed:',
      error.message
    );

    res.status(500).json({
      error: 'Unable to load order confirmation.'
    });
  }
});

// ADMIN GET PRODUCTS

// Admin uses the same small media links as the shop but needs actual quantities.
function adminProduct(p) {
  return { ...withPhotoLinks(p), photoRevision: p.photoRevision || 1 };
}

function createdProduct(doc) {
  const p = doc.toObject();
  const compact = src => /^data:image\//i.test(src || '') ? '@photo' : src;
  p.images = p.images.map(compact);
  p.colors = p.colors.map(c => ({ ...c, image: compact(c.image) }));
  return adminProduct(p);
}

// Never persist a generated thumbnail URL in place of its original image.
const isPhotoLink = src => typeof src === 'string' && /^\/media\//.test(src);
function stalePhoto() {
  return Object.assign(new Error('Photos have changed. Refresh Products and reopen the editor.'), { statusCode: 409 });
}
async function productChanges(existing, payload) {
  const patch = { ...payload };
  const gallerySame = JSON.stringify(payload.images) === JSON.stringify(existing.images);
  const colorsSame = payload.colors.length === existing.colors.length &&
    payload.colors.every((c, i) => c.image === existing.colors[i].image);
  if (gallerySame) delete patch.images;
  if (colorsSame) {
    delete patch.colors;
    payload.colors.forEach((color, i) => {
      for (const field of ['name', 'hex', 'stock']) {
        if (color[field] !== existing.colors[i][field]) patch['colors.' + i + '.' + field] = color[field];
      }
    });
  }
  if (gallerySame && colorsSame) return patch;

  // Read originals only when an edit moves or removes a referenced photo.
  const links = new Map();
  for (const src of [...existing.images, ...existing.colors.map(c => c.image)]) {
    if (!isPhotoLink(src)) continue;
    const [, , id, kind, position] = src.split('/');
    const i = Number.parseInt(position, 10);
    if (id === String(existing._id) && ['gallery', 'color'].includes(kind) &&
        src === imageRef('@photo', id, kind, i, existing.photoRevision)) links.set(src, [kind, i]);
  }
  const refs = [...(patch.images || []), ...(patch.colors || []).map(c => c.image)].filter(isPhotoLink);
  if (refs.some(src => !links.has(src))) throw stalePhoto();
  if (refs.length) {
    const raw = await Product.findById(existing._id).select('images colors.image photoRevision').maxTimeMS(8000).lean();
    if (!raw || (raw.photoRevision || 1) !== existing.photoRevision) throw stalePhoto();
    function resolve(src) {
      if (!isPhotoLink(src)) return src;
      const [kind, i] = links.get(src);
      const original = kind === 'gallery' ? raw.images[i] : raw.colors[i]?.image;
      if (!/^data:image\//i.test(original || '')) throw stalePhoto();
      return cleanImageSource(original);
    }
    if (patch.images) patch.images = patch.images.map(resolve);
    if (patch.colors) patch.colors = patch.colors.map(c => ({ ...c, image: resolve(c.image) }));
  }
  patch.photoRevision = Math.max(Date.now(), existing.photoRevision + 1);
  return patch;
}

app.get('/admin/api/products', async (req, res) => {
  try {
    const {
      page,
      limit,
      skip
    } = parsePagination(req.query, 200);

    const [products, total] = await Promise.all([
      Product.aggregate([{ $sort: { createdAt: -1, _id: -1 } }, { $skip: skip },
        { $limit: limit }, compactProduct]).option({ maxTimeMS: 8000 }),
      Product.countDocuments().maxTimeMS(8000)
    ]);

    res.json({
      products: products.map(adminProduct),
      total,
      page,
      limit
    });

  } catch (error) {
    console.error(
      'Admin GET products failed:',
      error.message
    );

    res.status(500).json({
      error: 'Unable to load products.'
    });
  }
});

// ADMIN CREATE PRODUCT

app.post(
  '/admin/api/products',
  requireSameOrigin,
  async (req, res) => {
    try {
      const payload = sanitizeProductPayload(req.body);
      if (payload.images.some(isPhotoLink) || payload.colors.some(c => isPhotoLink(c.image))) {
        throw new Error('Upload original photos for a new product.');
      }
      const product = new Product(payload);

      await product.save();

      res.status(201).json(createdProduct(product));

    } catch (error) {
      res.status(400).json({
        error:
          error.message || 'Unable to save product.'
      });
    }
  }
);

// SAVE PROMOTION — PRICE ONLY
// Does not modify stock, images, sizes or colors.

app.patch(
  '/admin/api/products/:id/pricing',
  requireSameOrigin,
  async (req, res) => {
    if (!requireValidObjectId(req.params.id, res)) {
      return;
    }

    try {
      const body = req.body;

      if (
        !body ||
        typeof body !== 'object' ||
        Array.isArray(body) ||

        !Object.prototype.hasOwnProperty.call(
          body,
          'price'
        ) ||

        !Object.prototype.hasOwnProperty.call(
          body,
          'salePrice'
        ) ||

        Object.keys(body).some(
          key => !['price', 'salePrice'].includes(key)
        )
      ) {
        return res.status(400).json({
          error: 'Provide only regular price and sale price.'
        });
      }

      const price = body.price;
      const salePrice = body.salePrice;

      const validMoney = n =>
        typeof n === 'number' &&
        Number.isFinite(n) &&
        n >= 0.001 &&
        n <= 10000000 &&
        Math.abs(
          n * 1000 - Math.round(n * 1000)
        ) < 0.00001;

      if (
        !validMoney(price) ||

        (
          salePrice !== null &&
          (
            !validMoney(salePrice) ||
            salePrice >= price
          )
        )
      ) {
        return res.status(400).json({
          error: 'Enter a positive regular price and a lower sale price (maximum 3 decimals), or remove the promotion.'
        });
      }

      const updated =
        await Product.findByIdAndUpdate(
          req.params.id,

          {
            $set: {
              price,
              salePrice
            }
          },

          {
            new: true, maxTimeMS: 8000,
            runValidators: true, projection: compactProduct.$project
          }
        ).lean();

      if (!updated) {
        return res.status(404).json({
          error: 'Product not found.'
        });
      }

      res.json(adminProduct(updated));

    } catch (error) {
      console.error(
        'Pricing update failed:',
        error.message
      );

      res.status(400).json({
        error:
          error.message ||
          'Unable to save promotion.'
      });
    }
  }
);

// ADMIN EDIT PRODUCT

app.put(
  '/admin/api/products/:id',
  requireSameOrigin,
  async (req, res) => {
    if (!requireValidObjectId(req.params.id, res)) {
      return;
    }

    try {
      const [row] = await Product.aggregate([
        { $match: { _id: new mongoose.Types.ObjectId(req.params.id) } }, compactProduct
      ]).option({ maxTimeMS: 8000 });
      const existing = row && adminProduct(row);

      if (!existing) {
        return res.status(404).json({
          error: 'Product not found.'
        });
      }

      const incoming = { ...req.body };
      if (incoming.photoRevision != null && incoming.photoRevision !== existing.photoRevision) {
        throw stalePhoto();
      }

      if (
        !Object.prototype.hasOwnProperty.call(
          incoming,
          'images'
        )
      ) {
        incoming.images = existing.images || [];
      }

      if (
        !Object.prototype.hasOwnProperty.call(
          incoming,
          'salePrice'
        )
      ) {
        incoming.salePrice =
          existing.salePrice ?? null;
      }

      const payload =
        sanitizeProductPayload(incoming);

      const activeOrders = await Order.find({
        productId: req.params.id,

        status: {
          $in: ['Pending', 'Confirmed']
        },

        stockTracked: true,
        stockReserved: true

      }).select(
        'size colorIndex colorName'
      ).maxTimeMS(8000).lean();

      for (const order of activeOrders) {
        if (
          order.size &&
          order.size !== 'One Size' &&

          !payload.sizes.some(
            variant => variant.size === order.size
          )
        ) {
          const error = new Error(
            `Cannot remove size ${order.size} while an active order is using it.`
          );

          error.statusCode = 409;
          throw error;
        }

        if (Number(order.colorIndex) >= 0) {
          const variant =
            payload.colors[Number(order.colorIndex)];

          if (
            !variant ||

            (
              order.colorName &&
              variant.name !== order.colorName
            )
          ) {
            const error = new Error(
              `Cannot remove or reorder colour ${order.colorName || ''} while an active order is using it.`
            );

            error.statusCode = 409;
            throw error;
          }
        }
      }

      const patch = await productChanges(existing, payload);
      const updated = await Product.findOneAndUpdate(
        { _id: existing._id, photoRevision: row.photoRevision ?? { $exists: false } },
        { $set: patch },
        { new: true, maxTimeMS: 8000, runValidators: true, projection: compactProduct.$project }
      ).lean();
      if (!updated) throw stalePhoto();
      res.json(adminProduct(updated));

    } catch (error) {
      const code =
        Number.isInteger(error.statusCode)
          ? error.statusCode
          : 400;

      res.status(code).json({
        error:
          error.message ||
          'Unable to update product.'
      });
    }
  }
);

// ADMIN DELETE PRODUCT

app.delete(
  '/admin/api/products/:id',
  requireSameOrigin,
  async (req, res) => {
    if (!requireValidObjectId(req.params.id, res)) {
      return;
    }

    try {
      const activeOrders = await Order.countDocuments({
        productId: req.params.id,

        status: {
          $in: ['Pending', 'Confirmed']
        }
      });

      if (activeOrders > 0) {
        return res.status(409).json({
          error: 'This product has pending or confirmed orders. Cancel or complete those orders before deleting the product.'
        });
      }

      const deleted =
        await Product.findByIdAndDelete(req.params.id);

      if (!deleted) {
        return res.status(404).json({
          error: 'Product not found.'
        });
      }

      res.json({
        message: 'Product deleted.'
      });

    } catch (error) {
      console.error(
        'Admin delete product failed:',
        error.message
      );

      res.status(500).json({
        error: 'Unable to delete product.'
      });
    }
  }
);

// ADMIN UPDATE STOCK

app.patch(
  '/admin/api/products/:id/stock',
  requireSameOrigin,
  async (req, res) => {
    if (!requireValidObjectId(req.params.id, res)) {
      return;
    }

    const {
      colorIndex,
      stock,
      size
    } = req.body || {};

    if (
      !Number.isInteger(stock) ||
      stock < 0 ||
      stock > 100000
    ) {
      return res.status(400).json({
        error: 'Stock must be a whole number between 0 and 100000.'
      });
    }

    try {
      const product =
        await Product.findById(req.params.id);

      if (!product) {
        return res.status(404).json({
          error: 'Product not found.'
        });
      }

      if (Number.isInteger(colorIndex)) {
        if (!product.colors[colorIndex]) {
          return res.status(400).json({
            error: 'Color index is out of range.'
          });
        }

        product.colors[colorIndex].stock = stock;

      } else if (typeof size === 'string') {
        const entry =
          normalizeSizes(product.sizes).find(
            item => item.size === size
          );

        if (!entry) {
          return res.status(404).json({
            error: 'Size not found.'
          });
        }

        product.sizes =
          normalizeSizes(product.sizes).map(
            item =>
              item.size === size
                ? { size, stock }
                : item
          );

      } else {
        return res.status(400).json({
          error: 'Provide a colorIndex or size.'
        });
      }

      await product.save();

      res.json(productToPublic(product));

    } catch (error) {
      res.status(400).json({
        error:
          error.message ||
          'Unable to update stock.'
      });
    }
  }
);

// ADMIN GET ORDERS

app.get('/admin/api/orders', async (req, res) => {
  try {
    const {
      page,
      limit,
      skip
    } = parsePagination(req.query, 500);

    const [orders, total] = await Promise.all([
      Order.find()
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),

      Order.countDocuments()
    ]);

    res.json({
      orders,
      total,
      page,
      limit
    });

  } catch (error) {
    console.error(
      'Admin GET orders failed:',
      error.message
    );

    res.status(500).json({
      error: 'Unable to load orders.'
    });
  }
});

// ADMIN UPDATE ORDER STATUS

app.put(
  '/admin/api/orders/:id',
  requireSameOrigin,
  async (req, res) => {
    if (!requireValidObjectId(req.params.id, res)) {
      return;
    }

    const status = req.body && req.body.status;

    const statuses = [
      'Pending',
      'Confirmed',
      'Shipped',
      'Delivered',
      'Cancelled'
    ];

    if (!statuses.includes(status)) {
      return res.status(400).json({
        error: 'Invalid order status.'
      });
    }

    let session;
    let updatedOrder;

    try {
      session = await mongoose.startSession();

      await session.withTransaction(async () => {
        const order =
          await Order.findById(req.params.id)
            .session(session);

        if (!order) {
          const error = new Error(
            'Order not found.'
          );

          error.statusCode = 404;
          throw error;
        }

        if (order.status === status) {
          updatedOrder = order;
          return;
        }

        if (
          status === 'Cancelled' &&
          ['Shipped', 'Delivered'].includes(
            order.status
          )
        ) {
          const error = new Error(
            'A shipped or delivered order cannot be cancelled here. Handle the return separately.'
          );

          error.statusCode = 409;
          throw error;
        }

        if (
          order.stockTracked &&
          status === 'Cancelled' &&
          order.stockReserved
        ) {
          const restored =
            await adjustInventoryForOrder(
              order,
              +1,
              session
            );

          if (!restored) {
            console.warn(
              `Could not restore stock for cancelled order ${order._id}; its original variant was changed or deleted.`
            );
          }

          order.stockReserved = false;

        } else if (
          order.stockTracked &&
          order.status === 'Cancelled' &&
          status !== 'Cancelled' &&
          !order.stockReserved
        ) {
          const reserved =
            await adjustInventoryForOrder(
              order,
              -1,
              session
            );

          if (!reserved) {
            const error = new Error(
              'The original product or variant is no longer available. Update the product before reactivating this order.'
            );

            error.statusCode = 409;
            throw error;
          }

          order.stockReserved = true;
        }

        order.status = status;

        await order.save({ session });

        updatedOrder = order;
      });

      res.json(updatedOrder);

    } catch (error) {
      const code =
        Number.isInteger(error.statusCode)
          ? error.statusCode
          : 400;

      console.error(
        'Admin update order failed:',
        error.message
      );

      res.status(code).json({
        error: error.statusCode
          ? error.message
          : 'Unable to update order status.'
      });

    } finally {
      if (session) await session.endSession();
    }
  }
);

// ADMIN DELETE ORDER

app.delete(
  '/admin/api/orders/:id',
  requireSameOrigin,
  async (req, res) => {
    if (!requireValidObjectId(req.params.id, res)) {
      return;
    }

    let session;

    try {
      session = await mongoose.startSession();

      await session.withTransaction(async () => {
        const order =
          await Order.findById(req.params.id)
            .session(session);

        if (!order) {
          const error = new Error(
            'Order not found.'
          );

          error.statusCode = 404;
          throw error;
        }

        if (
          order.stockTracked &&
          order.stockReserved &&
          ['Pending', 'Confirmed'].includes(
            order.status
          )
        ) {
          const restored =
            await adjustInventoryForOrder(
              order,
              +1,
              session
            );

          if (!restored) {
            console.warn(
              `Could not restore stock before deleting order ${order._id}; original variant is missing.`
            );
          }
        }

        await Order.deleteOne({
          _id: order._id
        }).session(session);
      });

      res.json({
        message: 'Order deleted.'
      });

    } catch (error) {
      const code =
        Number.isInteger(error.statusCode)
          ? error.statusCode
          : 500;

      console.error(
        'Admin delete order failed:',
        error.message
      );

      res.status(code).json({
        error: error.statusCode
          ? error.message
          : 'Unable to delete order.'
      });

    } finally {
      if (session) await session.endSession();
    }
  }
);

// ADMIN BANNER MANAGEMENT

app.get('/admin/api/banner', async (req, res) => {
  try {
    const banner = await Banner.findOne()
      .sort({ updatedAt: -1 })
      .lean();

    res.json(
      banner || { slides: [] }
    );

  } catch (error) {
    res.status(500).json({
      error: 'Unable to load banner settings.'
    });
  }
});

app.post(
  '/admin/api/banner',
  requireSameOrigin,
  async (req, res) => {
    try {
      if (
        !req.body ||
        !Array.isArray(req.body.slides) ||
        req.body.slides.length > 12
      ) {
        return res.status(400).json({
          error: 'Banner must contain an array of at most 12 slides.'
        });
      }

      const slides = req.body.slides.map(
        (slide, index) => {
          if (!slide || typeof slide !== 'object') {
            throw new Error(
              `Invalid banner slide #${index + 1}.`
            );
          }

          return {
            imageUrl: cleanImageSource(
              slide.imageUrl,
              `Banner image #${index + 1}`
            ),

            linkUrl: cleanLink(slide.linkUrl),

            caption: cleanText(
              slide.caption == null
                ? ''
                : String(slide.caption),

              `Banner caption #${index + 1}`,
              240,
              false
            )
          };
        }
      );

      if (slides.some(slide => !slide.imageUrl)) {
        return res.status(400).json({
          error: 'Every banner slide needs an image.'
        });
      }

      const banner =
        await Banner.findOneAndUpdate(
          {},

          {
            $set: {
              slides,
              updatedAt: new Date()
            }
          },

          {
            upsert: true,
            new: true,
            setDefaultsOnInsert: true
          }
        );

      res.json(banner);

    } catch (error) {
      res.status(400).json({
        error:
          error.message ||
          'Unable to save banner.'
      });
    }
  }
);

// ADMIN PUSH NOTIFICATIONS API

app.get(
  '/admin/api/push/config',
  async (req, res) => {
    try {
      const subscriptionCount =
        await PushSubscription.countDocuments();

      res.json({
        configured: pushConfigured,

        publicKey: pushConfigured
          ? VAPID_PUBLIC_KEY
          : null,

        subscriptionCount
      });

    } catch (_) {
      res.status(500).json({
        error: 'Unable to read notification settings.'
      });
    }
  }
);

app.post(
  '/admin/api/push/subscriptions',
  requireSameOrigin,
  async (req, res) => {
    try {
      if (!pushConfigured) {
        return res.status(503).json({
          error: 'Web Push is not configured on the server yet.'
        });
      }

      const subscription =
        req.body && req.body.subscription;

      const endpoint =
        subscription && subscription.endpoint;

      const keys =
        subscription && subscription.keys;

      if (
        typeof endpoint !== 'string' ||
        endpoint.length > 3000 ||
        !/^https:\/\//i.test(endpoint) ||

        !keys ||
        typeof keys.p256dh !== 'string' ||
        typeof keys.auth !== 'string' ||
        keys.p256dh.length > 200 ||
        keys.auth.length > 200
      ) {
        return res.status(400).json({
          error: 'Invalid browser push subscription.'
        });
      }

      await PushSubscription.findOneAndUpdate(
        { endpoint },

        {
          $set: {
            endpoint,

            keys: {
              p256dh: keys.p256dh,
              auth: keys.auth
            },

            userAgent: String(
              req.body.userAgent || ''
            ).slice(0, 500),

            updatedAt: new Date()
          },

          $setOnInsert: {
            createdAt: new Date()
          }
        },

        {
          upsert: true,
          new: true,
          setDefaultsOnInsert: true
        }
      );

      res.status(201).json({
        ok: true
      });

    } catch (error) {
      console.error(
        'Save push subscription failed:',
        error.message
      );

      res.status(500).json({
        error: 'Could not save notification subscription.'
      });
    }
  }
);

app.delete(
  '/admin/api/push/subscriptions',
  requireSameOrigin,
  async (req, res) => {
    try {
      const endpoint =
        req.body && req.body.endpoint;

      if (
        typeof endpoint !== 'string' ||
        endpoint.length > 3000 ||
        !/^https:\/\//i.test(endpoint)
      ) {
        return res.status(400).json({
          error: 'A valid subscription endpoint is required.'
        });
      }

      await PushSubscription.deleteOne({
        endpoint
      });

      res.json({
        ok: true
      });

    } catch (_) {
      res.status(500).json({
        error: 'Could not remove notification subscription.'
      });
    }
  }
);

// CHECKOUT — SERVER AUTHORITATIVE PRICE

app.post(
  '/api/orders',
  rateLimitOrders,
  async (req, res) => {
    if (!req.is('application/json')) {
      return res.status(415).json({
        error: 'Orders must be submitted as JSON.'
      });
    }

    const body = req.body || {};

    let customerName;
    let customerPhone;
    let customerAddress;

    try {
      customerName = cleanText(
        body.customerName,
        'Name',
        100,
        true
      );

      customerAddress = cleanText(
        body.customerAddress,
        'Address',
        500,
        true
      );

      customerPhone = cleanText(
        body.customerPhone,
        'Phone',
        20,
        true
      ).replace(/[\s-]/g, '');

      if (
        !/^(?:\+?216|00216)?[2-9]\d{7}$/
          .test(customerPhone)
      ) {
        return res.status(400).json({
          error: 'Enter a valid Tunisian phone number (8 digits, optionally prefixed by +216).'
        });
      }

      if (!mongoose.isValidObjectId(body.productId)) {
        return res.status(400).json({
          error: 'Invalid product.'
        });
      }

    } catch (error) {
      return res.status(400).json({
        error:
          error.message ||
          'Invalid order details.'
      });
    }

    const colorIndex =
      body.colorIndex == null
        ? -1
        : Number(body.colorIndex);

    if (
      !Number.isInteger(colorIndex) ||
      colorIndex < -1 ||
      colorIndex > 29
    ) {
      return res.status(400).json({
        error: 'Invalid color selection.'
      });
    }

    const requestedSize =
      typeof body.size === 'string'
        ? body.size.trim()
        : '';

    let session;
    let order;

    try {
      session = await mongoose.startSession();

      await session.withTransaction(async () => {
        const product =
          await Product.findById(body.productId)
            .session(session);

        if (!product) {
          const error = new Error(
            'This product is no longer available.'
          );

          error.statusCode = 404;
          throw error;
        }

        if (
          Array.isArray(product.sizes) &&

          product.sizes.some(
            item => typeof item === 'string'
          )
        ) {
          product.sizes =
            normalizeSizes(product.sizes);

          await product.save({ session });
        }

        // Reject checkout if the displayed price changed.

        if (
          body.expectedPrice != null &&

          (
            !Number.isFinite(
              Number(body.expectedPrice)
            ) ||

            Math.abs(
              Number(body.expectedPrice) -
              effectiveProductPrice(product)
            ) > 0.000001
          )
        ) {
          const error = new Error(
            'The price has changed. Refresh the product page before ordering.'
          );

          error.statusCode = 409;
          throw error;
        }

        const sizes =
          normalizeSizes(product.sizes);

        const colors =
          product.colors || [];

        let selectedSize = 'One Size';
        let selectedColor = null;

        // SIZE VALIDATION

        if (sizes.length) {
          if (
            !requestedSize ||
            requestedSize.length > 24
          ) {
            const error = new Error(
              'Please choose a size.'
            );

            error.statusCode = 400;
            throw error;
          }

          selectedSize = requestedSize;

          const sizeVariant = sizes.find(
            item => item.size === selectedSize
          );

          if (!sizeVariant) {
            const error = new Error(
              'Selected size is not valid.'
            );

            error.statusCode = 400;
            throw error;
          }

          if (sizeVariant.stock <= 0) {
            const error = new Error(
              'Selected size is sold out.'
            );

            error.statusCode = 409;
            throw error;
          }
        }

        // COLOR VALIDATION

        if (colors.length) {
          if (
            colorIndex < 0 ||
            !colors[colorIndex]
          ) {
            const error = new Error(
              'Please choose a color.'
            );

            error.statusCode = 400;
            throw error;
          }

          selectedColor = colors[colorIndex];

          if (selectedColor.stock <= 0) {
            const error = new Error(
              'Selected color is sold out.'
            );

            error.statusCode = 409;
            throw error;
          }
        }

        // ATOMIC STOCK RESERVATION

        const filter = {
          _id: product._id
        };

        const update = {
          $inc: {}
        };

        const arrayFilters = [];

        if (colors.length) {
          filter[`colors.${colorIndex}.stock`] = {
            $gt: 0
          };

          update.$inc[
            `colors.${colorIndex}.stock`
          ] = -1;
        }

        if (sizes.length) {
          filter.sizes = {
            $elemMatch: {
              size: selectedSize,

              stock: {
                $gt: 0
              }
            }
          };

          update.$inc[
            'sizes.$[selectedSize].stock'
          ] = -1;

          arrayFilters.push({
            'selectedSize.size': selectedSize,

            'selectedSize.stock': {
              $gt: 0
            }
          });
        }

        if (Object.keys(update.$inc).length) {
          const options = {
            new: true,
            session
          };

          if (arrayFilters.length) {
            options.arrayFilters = arrayFilters;
          }

          const updated =
            await Product.findOneAndUpdate(
              filter,
              update,
              options
            );

          if (!updated) {
            const error = new Error(
              'This variant just sold out. Please refresh and choose another.'
            );

            error.statusCode = 409;
            throw error;
          }
        }

        // SAVE ORDER USING REAL SALE PRICE

        order = new Order({
          customerName,
          customerPhone,
          customerAddress,

          productId: String(product._id),

          colorIndex: selectedColor
            ? colorIndex
            : -1,

          productName: product.name,

          size: selectedSize,

          colorName: selectedColor
            ? selectedColor.name
            : '',

          totalPrice: effectiveProductPrice(product),

          status: 'Pending',

          stockTracked: Boolean(
            colors.length || sizes.length
          ),

          stockReserved: Boolean(
            colors.length || sizes.length
          )
        });

        await order.save({ session });
      });

    } catch (error) {
      const status =
        Number.isInteger(error.statusCode)
          ? error.statusCode
          : 400;

      console.error(
        'Order creation failed:',
        error.message
      );

      const publicMessage =
        Number.isInteger(error.statusCode)
          ? error.message
          : 'Unable to place this order right now. Please try again.';

      return res.status(status).json({
        error: publicMessage
      });

    } finally {
      if (session) {
        await session.endSession();
      }
    }

    // Push failure must never cancel a saved order.

    sendNewOrderPush(order).catch(error => {
      console.error(
        'Unexpected push error:',
        error.message
      );
    });

    return res.status(201).json({
      _id: order._id,
      status: order.status,
      productName: order.productName,
      totalPrice: order.totalPrice
    });
  }
);

// HTML ROUTES

app.get('/product', async (req, res) => {
  res.setHeader(
    'Cache-Control',
    'no-cache'
  );

  let ogTitle = 'VAL10 | Archive Piece';

  let ogDesc =
    'Underground luxury streetwear — VAL10 Store';

  let ogImage = '';

  const id = req.query.id;

  if (typeof id === 'string' && mongoose.isValidObjectId(id) && /bot|facebookexternalhit|whatsapp|twitter|linkedin|slack|discord|telegram/i.test(req.get('user-agent') || '')) {
    try {
      const product =
        await getPiece(id);

      if (product) {
        ogTitle = `VAL10 | ${product.name}`;

        ogDesc =
          product.description || ogDesc;

        ogImage =
          product.colors?.[0]?.image ||
          product.images?.[0] ||
          '';
      }

    } catch (_) {
      // Render the standard product shell.
    }
  }

  const fs = require('fs');

  const html = fs.readFileSync(
    path.join(PUBLIC_DIR, 'product.html'),
    'utf8'
  );

  const safeTitle = escHtml(ogTitle);
  const safeDesc = escHtml(ogDesc);

  if (ogImage.startsWith('/') && process.env.RENDER_EXTERNAL_URL) {
    ogImage = new URL(ogImage, process.env.RENDER_EXTERNAL_URL).href;
  }
  const safeImage = ogImage
    ? escHtml(ogImage)
    : '';

  const ogTags =
    `<meta property="og:title" content="${safeTitle}" />\n` +

    `<meta property="og:description" content="${safeDesc}" />\n` +

    '<meta property="og:type" content="product" />\n' +

    (
      safeImage
        ? `<meta property="og:image" content="${safeImage}" />\n`
        : ''
    ) +

    `<meta name="description" content="${safeDesc}" />`;

  res.type('html').send(
    html.replace(
      '<!-- OG_PLACEHOLDER -->',
      ogTags
    )
  );
});

app.get('/confirmation', (req, res) => {
  res.sendFile(
    path.join(PUBLIC_DIR, 'confirmation.html')
  );
});

app.get('/privacy', (req, res) => {
  res.sendFile(
    path.join(PUBLIC_DIR, 'privacy.html')
  );
});

app.get('/terms', (req, res) => {
  res.sendFile(
    path.join(PUBLIC_DIR, 'terms.html')
  );
});

app.get('/shipping', (req, res) => {
  res.sendFile(
    path.join(PUBLIC_DIR, 'shipping.html')
  );
});

// STATIC FILES

app.use(express.static(PUBLIC_DIR, {
  index: 'index.html',

  dotfiles: 'ignore',

  etag: true,

  maxAge: IS_PRODUCTION ? '1h' : 0,

  setHeaders(res, filePath) {
    if (
      filePath.endsWith('.html') ||
      filePath.endsWith('service-worker.js') ||
      filePath.endsWith('manifest.webmanifest')
    ) {
      res.setHeader(
        'Cache-Control',
        'no-cache'
      );
    }
  }
}));

// ERROR HANDLING

app.use((req, res) => {
  res.status(404).send('Not found.');
});

app.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }

  if (
    error &&
    error.type === 'entity.too.large'
  ) {
    return res.status(413).json({
      error: 'Request is too large. Please use smaller images.'
    });
  }

  console.error(
    'Unhandled server error:',

    error && error.message
      ? error.message
      : error
  );

  return res.status(500).json({
    error: 'Unexpected server error.'
  });
});
