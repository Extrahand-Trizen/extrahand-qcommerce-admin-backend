import bcrypt from 'bcrypt';
import crypto from 'crypto';
import AdminUser, { IAdminUser } from '../models/AdminUser';
import { env } from '../config/env';
import { signAccessToken, signRefreshToken, verifyRefreshToken } from '../utils/jwt';
import { AppError } from '../utils/response';

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function parseExpiry(expiry: string): number {
  const match = expiry.match(/^(\d+)([smhd])$/);
  if (!match) return 7 * 24 * 60 * 60;
  const value = Number(match[1]);
  const unit = match[2];
  return value * ({ s: 1, m: 60, h: 3600, d: 86400 }[unit] || 1);
}

function refreshExpiry(): Date {
  return new Date(Date.now() + parseExpiry(env.REFRESH_TOKEN_EXPIRES_IN) * 1000);
}

async function storeRefreshToken(
  user: IAdminUser,
  refreshToken: string,
): Promise<void> {
  const now = new Date();
  user.refreshTokens = (user.refreshTokens || []).filter(
    (entry) => entry.expiresAt > now,
  );
  user.refreshTokens.push({
    tokenHash: hashToken(refreshToken),
    expiresAt: refreshExpiry(),
    createdAt: now,
  });
  if (user.refreshTokens.length > 5) {
    user.refreshTokens = user.refreshTokens.slice(-5);
  }
  await user.save();
}

export class AuthService {
  static async login(email: string, password: string) {
    const user = await AdminUser.findOne({ email: email.toLowerCase() }).select('+passwordHash +refreshTokens');
    if (!user || !user.isActive || user.status !== 'active') throw new AppError('Invalid credentials', 401);
    const valid = await user.comparePassword(password);
    if (!valid) throw new AppError('Invalid credentials', 401);

    user.lastLoginAt = new Date();
    await user.save();

    const payload = { sub: user._id.toString(), email: user.email, name: user.name, role: user.role };
    const refreshToken = signRefreshToken({ sub: user._id.toString() });
    await storeRefreshToken(user, refreshToken);
    return {
      accessToken: signAccessToken(payload),
      refreshToken,
      expiresIn: parseExpiry(env.JWT_EXPIRES_IN),
      user: { id: user._id, email: user.email, name: user.name, role: user.role },
    };
  }

  static async refreshAccessToken(refreshToken: string) {
    const { sub } = verifyRefreshToken(refreshToken);
    const user = await AdminUser.findById(sub).select('+refreshTokens');
    if (!user || !user.isActive || user.status !== 'active') {
      throw new AppError('User not found or inactive', 401);
    }

    const tokenHash = hashToken(refreshToken);
    const now = new Date();
    const stored = (user.refreshTokens || []).find(
      (entry) => entry.tokenHash === tokenHash && entry.expiresAt > now,
    );
    if (!stored) {
      throw new AppError('Invalid or expired refresh token', 401);
    }

    user.refreshTokens = (user.refreshTokens || []).filter(
      (entry) => entry.tokenHash !== tokenHash && entry.expiresAt > now,
    );
    const payload = { sub: user._id.toString(), email: user.email, name: user.name, role: user.role };
    const accessToken = signAccessToken(payload);
    const nextRefreshToken = signRefreshToken({ sub: user._id.toString() });
    await storeRefreshToken(user, nextRefreshToken);

    return {
      accessToken,
      refreshToken: nextRefreshToken,
      expiresIn: parseExpiry(env.JWT_EXPIRES_IN),
    };
  }

  static async logout(refreshToken: string, userId?: string): Promise<void> {
    if (!refreshToken) return;
    let subject = userId;
    if (!subject) {
      try {
        subject = verifyRefreshToken(refreshToken).sub;
      } catch {
        return;
      }
    }
    const user = await AdminUser.findById(subject).select('+refreshTokens');
    if (!user) return;
    const tokenHash = hashToken(refreshToken);
    user.refreshTokens = (user.refreshTokens || []).filter(
      (entry) => entry.tokenHash !== tokenHash,
    );
    await user.save();
  }

  static async register(name: string, email: string, password: string, role: import('../types').UserRole = 'CATALOGUE_ADMIN') {
    const existing = await AdminUser.findOne({ email: email.toLowerCase() });
    if (existing) throw new AppError('Email already registered', 409);
    const passwordHash = await bcrypt.hash(password, env.BCRYPT_SALT_ROUNDS);
    const user = await AdminUser.create({ name, email: email.toLowerCase(), passwordHash, role });
    return { id: user._id, email: user.email, name: user.name, role: user.role };
  }

  static async getMe(userId: string) {
    const user = await AdminUser.findById(userId);
    if (!user || !user.isActive || user.status !== 'active') {
      throw new AppError('User not found or inactive', 401);
    }
    return { id: user._id, email: user.email, name: user.name, role: user.role };
  }
}
