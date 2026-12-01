import dns from 'node:dns';
import mongoose from 'mongoose';
import { env } from './env';
import logger from './logger';

// Force IPv4 resolution first to prevent secureConnect socket timeouts on Atlas
try {
  dns.setDefaultResultOrder?.('ipv4first');
} catch {
  // Ignore if unsupported
}

try {
  dns.setServers(['8.8.8.8', '8.8.4.4']);
} catch {
  // Fallback to system DNS
}

export async function connectDatabase(): Promise<void> {
  try {
    await mongoose.connect(env.MONGODB_URI, {
      dbName: env.MONGODB_DB,
      serverSelectionTimeoutMS: 15000,
      connectTimeoutMS: 30000,
      socketTimeoutMS: 45000,
      maxPoolSize: 25,
      minPoolSize: 5,
      family: 4,
    });
    logger.info('MongoDB connected', { db: mongoose.connection.name });

    // Safeguard: Drop stale sellerId_1_code_1 index without partialFilterExpression
    try {
      const coll = mongoose.connection.collection('promotions');
      const indexes = await coll.indexes();
      const stale = indexes.find(
        (ix: { name?: string; partialFilterExpression?: unknown }) =>
          ix.name === 'sellerId_1_code_1' && !ix.partialFilterExpression
      );
      if (stale) {
        await coll.dropIndex('sellerId_1_code_1');
        logger.info('Dropped stale unique index sellerId_1_code_1 on promotions');
      }
      await coll.createIndex(
        { sellerId: 1, code: 1 },
        { unique: true, partialFilterExpression: { code: { $type: 'string' } } }
      );
    } catch (idxErr) {
      // Ignore if collection not created yet or index is current
    }
  } catch (error) {
    logger.error('MongoDB connection failed', { error });
    throw error;
  }
}

export async function disconnectDatabase(): Promise<void> {
  if (platformConnection && platformConnection.readyState !== 0) {
    try {
      await platformConnection.close();
    } catch {
      // ignore
    }
    platformConnection = null;
  }
  await mongoose.disconnect();
}

let platformConnection: mongoose.Connection | null = null;
let platformConnectionPromise: Promise<mongoose.Connection | null> | null = null;

export async function getPlatformDatabaseConnection(): Promise<mongoose.Connection | null> {
  const uri = (env as any).PLATFORM_MONGODB_URI?.trim() ||
    process.env.PLATFORM_MONGODB_URI?.trim() ||
    'mongodb+srv://adminUser:admin123@cluster0.f0cebtz.mongodb.net/extrahand?retryWrites=true&w=majority';
  if (!uri) return null;
  if (platformConnection && platformConnection.readyState === 1) {
    return platformConnection;
  }
  if (platformConnectionPromise) {
    return platformConnectionPromise;
  }
  platformConnectionPromise = (async () => {
    try {
      const conn = await mongoose.createConnection(uri, {
        serverSelectionTimeoutMS: 5000,
        maxPoolSize: 10,
        minPoolSize: 2,
        family: 4,
      }).asPromise();
      platformConnection = conn;
      logger.info('Platform MongoDB connected', { host: conn.host });
      return conn;
    } catch (err: any) {
      platformConnection = null;
      logger.warn('Failed to connect to Platform MongoDB for partner profiles', { error: err?.message });
      return null;
    } finally {
      platformConnectionPromise = null;
    }
  })();
  return platformConnectionPromise;
}
