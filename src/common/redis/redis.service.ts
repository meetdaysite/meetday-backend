import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { Redis } from 'ioredis';
import { withRetry } from '../utils/retry';

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private client: Redis;
  private readonly logger = new Logger(RedisService.name);

  constructor(private readonly configService: ConfigService) {}

  async onModuleInit() {
    this.client = new Redis({
      host: this.configService.get<string>('redis.host'),
      port: this.configService.get<number>('redis.port'),
      lazyConnect: true,
      // Exponential backoff capped at 30s for reconnections (e.g. tunnel drops)
      retryStrategy: (times) => Math.min(1000 * 2 ** (times - 1), 30_000),
      maxRetriesPerRequest: null,
    });

    this.client.on('ready', () => this.logger.log('Redis connected'));
    this.client.on('error', (err) => this.logger.error(`Redis error: ${err.message}`));

    await withRetry(() => this.client.connect(), {
      label: 'Redis',
      logger: this.logger,
    });
  }

  async onModuleDestroy() {
    await this.client.quit();
  }

  async get<T>(key: string): Promise<T | null> {
    const value = await this.client.get(key);
    return value ? (JSON.parse(value) as T) : null;
  }

  async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    await this.client.set(key, JSON.stringify(value), 'EX', ttlSeconds);
  }

  async del(key: string): Promise<void> {
    await this.client.del(key);
  }

  async sadd(key: string, ...members: string[]): Promise<number> {
    return this.client.sadd(key, ...members);
  }

  async srem(key: string, ...members: string[]): Promise<number> {
    return this.client.srem(key, ...members);
  }

  async smembers(key: string): Promise<string[]> {
    return this.client.smembers(key);
  }

  async scard(key: string): Promise<number> {
    return this.client.scard(key);
  }

  async expire(key: string, seconds: number): Promise<number> {
    return this.client.expire(key, seconds);
  }

  async incr(key: string): Promise<number> {
    return this.client.incr(key);
  }

  async exists(key: string): Promise<boolean> {
    return (await this.client.exists(key)) > 0;
  }

  async ttl(key: string): Promise<number> {
    return this.client.ttl(key);
  }

  /**
   * Acquires a short-lived NX lock in Redis. Distinguishes lock contention ('busy')
   * from Redis unavailability ('unavailable') so background workers can handle fallbacks safely.
   */
  async tryAcquireLock(
    key: string,
    ttlMs: number,
  ): Promise<{ status: 'acquired'; token: string } | { status: 'busy' } | { status: 'unavailable' }> {
    try {
      const token = randomUUID();
      const res = await this.client.set(key, token, 'PX', Math.max(100, ttlMs), 'NX');
      return res === 'OK' ? { status: 'acquired', token } : { status: 'busy' };
    } catch {
      return { status: 'unavailable' };
    }
  }

  async acquireLock(key: string, ttlMs: number): Promise<string | null> {
    const res = await this.tryAcquireLock(key, ttlMs);
    return res.status === 'acquired' ? res.token : null;
  }

  async releaseLock(key: string, token: string): Promise<void> {
    try {
      await this.client.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        1,
        key,
        token,
      );
    } catch {
      // Lock will expire automatically via TTL
    }
  }
}
