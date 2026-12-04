import { z } from 'zod';

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  APP_NAME: z.string().default('kalpak-saas-platform'),
  PORT: z.coerce.number().int().positive().default(4000),
  WEB_PORT: z.coerce.number().int().positive().default(3000),
  API_BASE_URL: z
    .string()
    .transform((val) => (val && !val.startsWith('http') ? `https://${val}` : val))
    .pipe(z.string().url())
    .default('http://localhost:4000'),
  WEB_BASE_URL: z
    .string()
    .transform((val) => (val && !val.startsWith('http') ? `https://${val}` : val))
    .pipe(z.string().url())
    .default('http://localhost:3000'),
  APP_BASE_DOMAIN: z.string().default('localhost'),

  // PostgreSQL Connection
  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL is required')
    .default('postgresql://kalpak_user:kalpak_secure_password@localhost:5432/kalpak_saas_db?schema=public'),
  DATABASE_POOL_MIN: z.coerce.number().int().nonnegative().default(2),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),

  // Redis Configuration
  REDIS_HOST: z.string().default('localhost'),
  REDIS_PORT: z.coerce.number().int().positive().default(6379),
  REDIS_PASSWORD: z.string().optional().default(''),
  REDIS_DB: z.coerce.number().int().nonnegative().default(0),

  // Session & Security
  SESSION_SECRET: z
    .string()
    .min(32, 'SESSION_SECRET must be at least 32 characters long')
    .default('dev_session_secret_replace_in_production_min_32_characters_long'),
  SESSION_TTL_HOURS: z.coerce.number().int().positive().default(24),
  SESSION_COOKIE_NAME: z.string().default('kalpak_session'),
  COOKIE_DOMAIN: z.string().default('localhost'),
  COOKIE_SECURE: z
    .string()
    .transform((val) => val === 'true')
    .default('false'),

  // CSRF Protection
  CSRF_SECRET: z
    .string()
    .min(32, 'CSRF_SECRET must be at least 32 characters long')
    .default('dev_csrf_secret_replace_in_production_min_32_characters_long'),

  // MFA Configuration
  MFA_APP_NAME: z.string().default('Kalpak Solutions'),
  MFA_BACKUP_CODES_COUNT: z.coerce.number().int().positive().default(10),
  MFA_ENCRYPTION_KEY: z
    .string()
    .min(32, 'MFA_ENCRYPTION_KEY must be at least 32 characters long')
    .default('dev_mfa_encryption_key_min_32_characters_must_be_set_in_production'),

  // Super Admin Bootstrap & Installation-Time Authorization
  INITIAL_BOOTSTRAP_SECRET: z
    .string()
    .min(32, 'INITIAL_BOOTSTRAP_SECRET must be at least 32 characters long')
    .default('dev_initial_bootstrap_secret_min_32_characters_long_for_install'),
  ENABLE_INITIAL_BOOTSTRAP: z
    .string()
    .transform((val) => val === 'true')
    .default('true'),

  // Logging & Observability
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  LOG_PRETTY: z
    .string()
    .transform((val) => val === 'true')
    .default('false'),

  // CORS Configuration
  CORS_ALLOWED_ORIGINS: z
    .string()
    .default('http://localhost:3000,http://127.0.0.1:3000')
    .transform((val) => val.split(',').map((origin) => origin.trim())),

  // Platform AI (Kalpak's own free Google Gemini key, shared by all companies; set in Render)
  AI_GEMINI_API_KEY: z.string().optional().default(''),
  /** Most AI calls one company may make per day with the platform key (protects the shared free quota) */
  AI_DAILY_CALLS_PER_COMPANY: z.coerce.number().int().min(0).default(200),

  // Razorpay Gateway Configuration (Loaded from Environment Variables)
  RAZORPAY_KEY_ID: z.string().optional().default(''),
  RAZORPAY_KEY_SECRET: z.string().optional().default(''),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional().default(''),

  // Inbound & Outbound Email Integration Configuration
  EMAIL_PROVIDER: z.enum(['gmail', 'resend', 'mailgun', 'postmark', 'sendgrid', 'generic', 'cloudmailin', 'smtp', 'brevo']).default('smtp'),
  EMAIL_PROVIDER_API_KEY: z.string().optional().default(''),
  EMAIL_WEBHOOK_SECRET: z.string().default('dev_inbound_email_webhook_secret_key_2026'),
  EMAIL_INBOUND_DOMAIN: z.string().default('inbound.kalpak.com'),
  EMAIL_WEBHOOK_BASE_URL: z.string().default('http://localhost:4000'),

  // SMTP Outbound Configuration (Brevo, Custom SMTP)
  SMTP_HOST: z.string().optional().default(''),
  SMTP_PORT: z.coerce.number().optional().default(2525),
  SMTP_USER: z.string().optional().default(''),
  SMTP_PASS: z.string().optional().default(''),
  SMTP_SECURE: z.string().optional().default('false'),

  // Gmail SMTP & OAuth Credentials
  GMAIL_USER: z.string().optional().default(''),
  GMAIL_APP_PASSWORD: z.string().optional().default(''),

  // CloudMailin Inbound Integration Configuration
  CLOUDMAILIN_USERNAME: z.string().optional().default(''),
  CLOUDMAILIN_PASSWORD: z.string().optional().default(''),
  CLOUDMAILIN_SECRET: z.string().optional().default(''),
  CLOUDMAILIN_DEFAULT_TENANT_SLUG: z.string().optional().default(''),

  // Google OAuth 2.0 & Gmail Integration
  GOOGLE_CLIENT_ID: z.string().optional().default(''),
  GOOGLE_CLIENT_SECRET: z.string().optional().default(''),
  GOOGLE_REDIRECT_URI: z.string().optional().default(''),

  // Outbound Email & Resend Configuration
  RESEND_API_KEY: z.string().optional().default(''),
  EMAIL_FROM: z.string().optional().default(''),
}).passthrough();

export type EnvConfig = z.infer<typeof envSchema>;

