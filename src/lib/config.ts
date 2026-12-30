import path from 'path';

import dotenv from 'dotenv';

dotenv.config();

const isProduction = process.env.NODE_ENV === 'production';

const allowedEmails = new Set(
  (process.env.ALLOWED_EMAILS ?? '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean),
);

if (isProduction && allowedEmails.size === 0) {
  throw new Error('ALLOWED_EMAILS must be set in production');
}

export const config = {
  port: Number(process.env.PORT) || 3000,
  databaseUrl: process.env.DATABASE_URL ?? '',
  jwtSecret: process.env.JWT_SECRET ?? 'dev-secret-change-me',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? '7d',
  resendApiKey: process.env.RESEND_API_KEY ?? '',
  mailFrom: process.env.MAIL_FROM ?? 'My Results <noreply@example.com>',
  autoDevApiKey: process.env.AUTODEV_API_KEY ?? '',
  carImageApiKey: process.env.CAR_IMAGE_API_KEY ?? '',
  groqApiKey: process.env.GROQ_API_KEY ?? '',
  groqModel: process.env.GROQ_MODEL ?? 'openai/gpt-oss-120b',
  uploadsDir: process.env.UPLOADS_DIR ?? path.join(process.cwd(), 'uploads'),
};

/** An empty list allows everyone; that is only possible outside production. */
export function isEmailAllowed(email: string) {
  return allowedEmails.size === 0 || allowedEmails.has(email.toLowerCase());
}
