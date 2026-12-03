import nodemailer from 'nodemailer';
import { config } from '../config.js';

export function isSmtpConfigured() {
  return Boolean(config.backlinks.smtpHost && config.backlinks.smtpUser && config.backlinks.smtpPass);
}

export async function sendOutreachEmail({ to, subject, body }) {
  if (!to || !subject || !body) {
    throw new Error('to, subject, and body are required');
  }
  if (!isSmtpConfigured()) {
    throw new Error('SMTP is not configured. Set SMTP_HOST, SMTP_USER, SMTP_PASS in .env');
  }

  const transporter = nodemailer.createTransport({
    host: config.backlinks.smtpHost,
    port: config.backlinks.smtpPort,
    secure: config.backlinks.smtpPort === 465,
    auth: {
      user: config.backlinks.smtpUser,
      pass: config.backlinks.smtpPass,
    },
  });

  const info = await transporter.sendMail({
    from: config.backlinks.smtpFrom || config.backlinks.smtpUser,
    to,
    subject,
    text: body,
  });

  return { messageId: info.messageId, accepted: info.accepted };
}
