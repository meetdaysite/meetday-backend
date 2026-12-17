import * as crypto from 'crypto';
import * as firebaseAdmin from 'firebase-admin';
import { Test } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { getQueueToken } from '@nestjs/bull';
import { AuthService, TokenUser } from './auth.service';
import { PrismaService } from '../../prisma/prisma.service';
import { CryptoService } from '../../common/crypto/crypto.service';
import { RedisService } from '../../common/redis/redis.service';
import { MailService } from '../../common/mail/mail.service';
import { ConsentService } from '../consent/consent.service';
import { StorageService } from '../../common/storage/storage.service';
import { TeamAccessService } from '../../common/team-access/team-access.service';
import { NotificationsService } from '../notifications/notifications.service';

// ── Helpers ─────────────────────────────────────────────────────────────────

function makePrisma() {
  const prisma: any = {
    user: {
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      update: jest.fn(),
    },
    role: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), create: jest.fn(), findFirst: jest.fn() },
    category: { findMany: jest.fn() },
    hostProfile: { create: jest.fn() },
    brandProfile: { create: jest.fn() },
    spaceProfile: { create: jest.fn() },
    orderAttendee: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
  };
  prisma.$transaction = jest.fn().mockImplementation(async (fn: any) => fn(prisma));
  return prisma;
}

const mockCrypto = { encrypt: jest.fn().mockReturnValue('enc::pan'), decrypt: jest.fn() };
const mockMailQueue = { add: jest.fn().mockResolvedValue(undefined) };
const mockTeamAccessService = {
  matchPendingHostInvite: jest.fn().mockResolvedValue(null),
  matchPendingBrandInvite: jest.fn().mockResolvedValue(null),
  getHostProfileIds: jest.fn().mockResolvedValue([]),
  getBrandProfileIds: jest.fn().mockResolvedValue([]),
};
const mockNotificationsService = { create: jest.fn().mockResolvedValue(undefined) };
const makeRedisMock = () => {
  const store = new Map<string, any>();
  return {
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    set: jest.fn(async (k: string, v: any) => {
      store.set(k, v);
    }),
    exists: jest.fn(async (k: string) => (store.has(k) ? 1 : 0)),
    del: jest.fn(async (k: string) => {
      store.delete(k);
    }),
    _store: store,
  };
};
const mockMailService = {
  sendEmailVerificationOtp: jest.fn().mockResolvedValue(undefined),
};

const tokenUser: TokenUser = {
  uid: 'firebase-uid-1',
  email: 'test@example.com',
  provider: 'password',
};

const userRole = { id: 'role-user-id', name: 'USER' };
const hostRole = { id: 'role-host-id', name: 'HOST' };
const createdUser = {
  id: 'user-id',
  email: 'test@example.com',
  phone: null,
  firstName: 'John',
  lastName: 'Doe',
  avatarUrl: null,
  isActive: true,
  role: { name: 'USER' },
  createdAt: new Date(),
};

// ── Test suite ───────────────────────────────────────────────────────────────

describe('AuthService', () => {
  let service: AuthService;
  let prisma: ReturnType<typeof makePrisma>;
  let redisMock: ReturnType<typeof makeRedisMock>;

  beforeEach(async () => {
    prisma = makePrisma();
    redisMock = makeRedisMock();
    jest.clearAllMocks();

    const module = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: prisma },
        { provide: CryptoService, useValue: mockCrypto },
        { provide: ConsentService, useValue: { hasActiveConsent: jest.fn().mockResolvedValue(false), grantConsent: jest.fn().mockResolvedValue(undefined) } },
        { provide: StorageService, useValue: { getPresignedDownloadUrl: jest.fn().mockResolvedValue('https://cdn.example.com/avatar') } },
        { provide: getQueueToken('mail'), useValue: mockMailQueue },
        { provide: TeamAccessService, useValue: mockTeamAccessService },
        { provide: NotificationsService, useValue: mockNotificationsService },
        { provide: RedisService, useValue: redisMock },
        { provide: MailService, useValue: mockMailService },
      ],
    }).compile();

    service = module.get(AuthService);
  });

  // ── register() — USER ─────────────────────────────────────────────────────

  describe('register() — USER', () => {
    it('creates a USER when none exists', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.role.findUniqueOrThrow.mockResolvedValue(userRole);
      prisma.user.create.mockResolvedValue(createdUser);

      const result = await service.register(
        tokenUser,
        { firstName: 'John', lastName: 'Doe', accountType: 'USER' },
      );

      expect(prisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ firebaseUid: tokenUser.uid }) }),
      );
      expect(result).toEqual(createdUser);
    });

    it('throws ConflictException when UID already registered', async () => {
      prisma.user.findUnique.mockResolvedValue(createdUser);

      await expect(
        service.register(tokenUser, { firstName: 'John', lastName: 'Doe' }),
      ).rejects.toThrow(ConflictException);
    });

    it('uses token email over body (identity resolution)', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.role.findUniqueOrThrow.mockResolvedValue(userRole);
      prisma.user.create.mockResolvedValue(createdUser);

      await service.register(tokenUser, { firstName: 'John', lastName: 'Doe' });

      expect(prisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ email: tokenUser.email }),
        }),
      );
    });

    it('throws UnprocessableEntityException when neither email nor phone is available', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      const noContactToken: TokenUser = { uid: 'uid', provider: 'password' };

      await expect(
        service.register(noContactToken, { firstName: 'John', lastName: 'Doe' }),
      ).rejects.toThrow(UnprocessableEntityException);
    });

    it('throws BadRequestException when firstName/lastName absent and displayName not in token', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      const minimalToken: TokenUser = { uid: 'uid', email: 'a@b.com', provider: 'password' };

      await expect(
        service.register(minimalToken, {}),
      ).rejects.toThrow(BadRequestException);
    });

    it('splits token displayName into firstName/lastName when body omits them', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.role.findUniqueOrThrow.mockResolvedValue(userRole);
      prisma.user.create.mockResolvedValue({ ...createdUser, firstName: 'Jane', lastName: 'Doe' });

      const googleToken: TokenUser = {
        uid: 'google-uid',
        email: 'jane@gmail.com',
        displayName: 'Jane Doe',
        provider: 'google.com',
      };
      await service.register(googleToken, {});

      expect(prisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ firstName: 'Jane', lastName: 'Doe' }),
        }),
      );
    });
  });

  // ── register() — HOST ─────────────────────────────────────────────────────

  describe('register() — HOST', () => {
    const categoryId = 'cat-uuid-1';
    const hostDto = {
      firstName: 'Priya',
      lastName: 'Nair',
      accountType: 'HOST' as const,
      hostType: 'INDIVIDUAL' as const,
      categoryIds: [categoryId],
      pan: 'ABCDE1234F',
    };
    const hostUser = { ...createdUser, role: { name: 'HOST' } };
    const hostProfile = { id: 'hp-id', userId: 'user-id', kycStatus: 'NOT_SUBMITTED', approvalStatus: 'PENDING', currentPlan: 'DISCOVER', categories: [], address: null };

    beforeEach(() => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.category.findMany.mockResolvedValue([{ id: categoryId }]);
      prisma.role.findUniqueOrThrow.mockResolvedValue(hostRole);
      prisma.user.create.mockResolvedValue(hostUser);
      prisma.hostProfile.create.mockResolvedValue(hostProfile);
    });

    it('creates User + HostProfile atomically via transaction', async () => {
      const result = await service.register(tokenUser, hostDto);

      expect(prisma.$transaction).toHaveBeenCalled();
      expect(prisma.user.create).toHaveBeenCalled();
      expect(prisma.hostProfile.create).toHaveBeenCalled();
      expect(result).toMatchObject({ role: { name: 'HOST' }, hostProfile: expect.objectContaining({ kycStatus: 'NOT_SUBMITTED' }) });
    });

    it('encrypts PAN before storing', async () => {
      await service.register(tokenUser, hostDto);

      expect(mockCrypto.encrypt).toHaveBeenCalledWith('ABCDE1234F');
      expect(prisma.hostProfile.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ panEncrypted: 'enc::pan' }),
        }),
      );
    });

    it('sets correct KYC/approval/plan defaults', async () => {
      await service.register(tokenUser, hostDto);

      expect(prisma.hostProfile.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            kycStatus: 'NOT_SUBMITTED',
            approvalStatus: 'APPROVED',
            currentPlan: 'DISCOVER',
          }),
        }),
      );
    });

    it('registers successfully when categoryIds is missing (categories are optional at signup)', async () => {
      prisma.category.findMany.mockResolvedValue([]);
      await expect(
        service.register(tokenUser, { ...hostDto, categoryIds: undefined }),
      ).resolves.toBeDefined();
    });

    it('registers successfully when categoryIds is empty', async () => {
      prisma.category.findMany.mockResolvedValue([]);
      await expect(
        service.register(tokenUser, { ...hostDto, categoryIds: [] }),
      ).resolves.toBeDefined();
    });

    it('throws BadRequestException when hostType is missing', async () => {
      await expect(
        service.register(tokenUser, { ...hostDto, hostType: undefined }),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when categoryIds contain invalid UUIDs', async () => {
      prisma.category.findMany.mockResolvedValue([]); // none found

      await expect(
        service.register(tokenUser, hostDto),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when phone-OTP token has no email and none provided in dto', async () => {
      const phoneTokenUser: TokenUser = { uid: 'fb-phone-uid', phone: '+919876543210', provider: 'phone' };

      await expect(
        service.register(phoneTokenUser, hostDto),
      ).rejects.toThrow(BadRequestException);
    });

    it('accepts dto.email as fallback for phone-OTP HOST registration', async () => {
      const phoneTokenUser: TokenUser = { uid: 'fb-phone-uid', phone: '+919876543210', provider: 'phone' };

      const result = await service.register(phoneTokenUser, { ...hostDto, email: 'priya@example.com' });

      expect(prisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ email: 'priya@example.com' }),
        }),
      );
      expect(result).toMatchObject({ role: { name: 'HOST' } });
    });
  });

  // ── register() — attaching a second profile to an existing account ──────

  describe('register() — cross-portal (attach second profile)', () => {
    const brandDto = {
      firstName: 'Priya',
      lastName: 'Nair',
      accountType: 'BRAND' as const,
      brandName: 'Acme Co',
    };
    const hostDto2 = {
      firstName: 'Priya',
      lastName: 'Nair',
      accountType: 'HOST' as const,
      hostType: 'INDIVIDUAL' as const,
    };
    const existingBrandUser = { id: 'user-id', role: { name: 'BRAND' }, hostProfile: null, brandProfile: { id: 'bp-id' } };
    const existingHostUser = { id: 'user-id', role: { name: 'HOST' }, hostProfile: { id: 'hp-id' }, brandProfile: null };

    it('attaches a HostProfile onto an existing BRAND user instead of rejecting', async () => {
      prisma.user.findUnique.mockResolvedValue(existingBrandUser);
      prisma.category.findMany.mockResolvedValue([]);
      prisma.user.findUniqueOrThrow.mockResolvedValue({ ...createdUser, role: { name: 'BRAND' } });
      prisma.hostProfile.create.mockResolvedValue({ id: 'hp-id-2', categories: [], address: null });

      const result = await service.register(tokenUser, hostDto2);

      expect(prisma.hostProfile.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ userId: 'user-id' }) }),
      );
      expect(prisma.user.create).not.toHaveBeenCalled();
      expect(result).toMatchObject({ role: { name: 'BRAND' }, hostProfile: expect.objectContaining({ id: 'hp-id-2' }) });
    });

    it('attaches a BrandProfile onto an existing HOST user instead of rejecting', async () => {
      prisma.user.findUnique.mockResolvedValue(existingHostUser);
      prisma.user.findUniqueOrThrow.mockResolvedValue({ ...createdUser, role: { name: 'HOST' } });
      prisma.brandProfile.create.mockResolvedValue({ id: 'bp-id-2' });

      const result = await service.register(tokenUser, brandDto);

      expect(prisma.brandProfile.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ userId: 'user-id', brandName: 'Acme Co' }) }),
      );
      expect(prisma.user.create).not.toHaveBeenCalled();
      expect(result).toMatchObject({ role: { name: 'HOST' }, brandProfile: expect.objectContaining({ id: 'bp-id-2' }) });
    });

    it('throws ConflictException when re-registering a profile type already held', async () => {
      prisma.user.findUnique.mockResolvedValue(existingHostUser);

      await expect(service.register(tokenUser, hostDto2)).rejects.toThrow(ConflictException);
      expect(prisma.hostProfile.create).not.toHaveBeenCalled();
    });
  });

  // ── activateAccount() ─────────────────────────────────────────────────────

  describe('activateAccount()', () => {
    it('sets isActive=true for an inactive invited admin', async () => {
      prisma.user.findUnique.mockResolvedValue({ isActive: false, mustCompleteProfile: true });
      prisma.user.update.mockResolvedValue({ isActive: true, mustCompleteProfile: false, role: userRole });

      await service.activateAccount('firebase-uid');

      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { isActive: true, mustCompleteProfile: false },
        }),
      );
    });

    it('throws NotFoundException when user does not exist', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(service.activateAccount('uid')).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException when account is already active (mustCompleteProfile=false)', async () => {
      prisma.user.findUnique.mockResolvedValue({ isActive: true, mustCompleteProfile: false });

      await expect(service.activateAccount('uid')).rejects.toThrow(BadRequestException);
    });
  });

  // ── completeProfile() ─────────────────────────────────────────────────────

  describe('completeProfile()', () => {
    const dto = { firstName: 'Aishik', lastName: 'Sikdar', phone: '+919876543210' };

    it('updates firstName, lastName, phone and activates the account', async () => {
      prisma.user.findUnique.mockResolvedValue({ mustCompleteProfile: true });
      prisma.user.update.mockResolvedValue({ ...dto, isActive: true, mustCompleteProfile: false, role: userRole });

      await service.completeProfile('uid', dto);

      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ firstName: 'Aishik', isActive: true, mustCompleteProfile: false }),
        }),
      );
    });

    it('throws NotFoundException when user does not exist', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      await expect(service.completeProfile('uid', dto)).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException when profile is already complete', async () => {
      prisma.user.findUnique.mockResolvedValue({ mustCompleteProfile: false });
      await expect(service.completeProfile('uid', dto)).rejects.toThrow(BadRequestException);
    });
  });

  // ── getMe() ───────────────────────────────────────────────────────────────

  describe('getMe()', () => {
    it('returns user with role, admin/host/brand access flags, and userProfile', async () => {
      const fullUser = { ...createdUser, userProfile: null, adminRole: null, hostProfile: null, brandProfile: null };
      prisma.user.findUnique.mockResolvedValue(fullUser);

      const result = await service.getMe('firebase-uid');
      expect(result).toEqual({
        ...createdUser,
        userProfile: null,
        adminRole: null,
        hasHostAccess: false,
        hasBrandAccess: false,
        hasSpaceAccess: false,
      });
    });

    it('reports hasHostAccess/hasBrandAccess/hasSpaceAccess/adminRole when those are present', async () => {
      const fullUser = {
        ...createdUser,
        adminRole: { name: 'CITY_ADMIN' },
        hostProfile: { id: 'hp-id' },
        brandProfile: { id: 'bp-id' },
        spaceProfile: { id: 'sp-id' },
      };
      prisma.user.findUnique.mockResolvedValue(fullUser);

      const result = await service.getMe('firebase-uid');
      expect(result).toMatchObject({
        adminRole: 'CITY_ADMIN',
        hasHostAccess: true,
        hasBrandAccess: true,
        hasSpaceAccess: true,
      });
    });

    it('throws NotFoundException when user is not registered', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      await expect(service.getMe('unknown-uid')).rejects.toThrow(NotFoundException);
    });
  });

  // ── Space Partner Registration & Attachment ────────────────────────────────

  describe('Space Partner registration', () => {
    const spaceDto: any = {
      firstName: 'Test',
      lastName: 'Partner',
      accountType: 'SPACE',
      businessName: 'WeWork India',
      operatingCities: ['Bengaluru', 'Delhi'],
      phone: '+919876543210',
    };

    it('creates a new User and SpaceProfile for a brand-new user', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.role.findUnique.mockResolvedValue({ id: 'space-role-id', name: 'SPACE_PARTNER' });
      prisma.role.findUniqueOrThrow.mockResolvedValue({ id: 'space-role-id', name: 'SPACE_PARTNER' });
      prisma.user.create.mockResolvedValue(createdUser);
      prisma.spaceProfile.create.mockResolvedValue({
        id: 'space-profile-id',
        userId: createdUser.id,
        businessName: 'WeWork India',
        operatingCities: ['Bengaluru', 'Delhi'],
      });

      const result = await service.register(tokenUser, spaceDto);
      expect(result).toBeDefined();
      expect(prisma.spaceProfile.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            businessName: 'WeWork India',
            operatingCities: ['Bengaluru', 'Delhi'],
          }),
        }),
      );
    });

    it('attaches SpaceProfile to an EXISTING Community/Brand user without conflict', async () => {
      const existingUser = {
        id: 'existing-user-id',
        firebaseUid: tokenUser.uid,
        email: tokenUser.email,
        phone: '+919876543210',
        firstName: 'Existing',
        lastName: 'User',
        hostProfile: { id: 'hp-1' },
        brandProfile: null,
        spaceProfile: null,
      };
      prisma.user.findUnique.mockResolvedValue(existingUser);
      prisma.user.findUniqueOrThrow.mockResolvedValue(existingUser);
      prisma.spaceProfile.create.mockResolvedValue({
        id: 'new-space-id',
        userId: existingUser.id,
        businessName: 'WeWork India',
        operatingCities: ['Bengaluru', 'Delhi'],
      });

      const result = await service.register(tokenUser, spaceDto);
      expect(result).toBeDefined();
      expect(prisma.spaceProfile.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            userId: 'existing-user-id',
            businessName: 'WeWork India',
          }),
        }),
      );
    });
  });

  // ── syncPhone, sendEmailOtp, verifyEmailOtp & verification flags ──────────

  describe('syncPhone(), email OTP, and getMe() verification flags', () => {
    const fbAuthMock = {
      getUserByEmail: jest.fn(),
      updateUser: jest.fn(),
    };

    beforeEach(() => {
      jest.spyOn(firebaseAdmin, 'auth').mockReturnValue(fbAuthMock as any);
      fbAuthMock.getUserByEmail.mockReset();
      fbAuthMock.updateUser.mockReset();
    });

    it('syncPhone rejects missing JWT phone and duplicate phone across users, otherwise saves phone', async () => {
      await expect(service.syncPhone({ uid: 'fb-1', provider: 'google.com' })).rejects.toThrow(
        BadRequestException,
      );

      prisma.user.findUnique.mockResolvedValue({ id: 'u-1', phone: null });
      prisma.user.findFirst.mockResolvedValue({ id: 'u-other' });
      await expect(
        service.syncPhone({ uid: 'fb-1', phone: '+919876543210', provider: 'google.com' }),
      ).rejects.toThrow(ConflictException);

      prisma.user.findFirst.mockResolvedValue(null);
      prisma.user.update.mockResolvedValue({ id: 'u-1', phone: '+919876543210' });
      const res = await service.syncPhone({
        uid: 'fb-1',
        phone: '+91 98765-43210',
        provider: 'google.com',
      });
      expect(res).toEqual({ phone: '+919876543210', phoneVerified: true });
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'u-1' },
        data: { phone: '+919876543210' },
      });
    });

    it('sendEmailOtp rejects locked emails and duplicates in Postgres or Firebase, enforces cooldown, and hashes OTP in Redis', async () => {
      await expect(
        service.sendEmailOtp({ uid: 'fb-1', provider: 'google.com', emailVerified: true }, 'a@b.com'),
      ).rejects.toThrow(BadRequestException);

      prisma.user.findUnique.mockResolvedValue({ id: 'u-1' });
      prisma.user.findFirst.mockResolvedValue({ id: 'u-other' });
      await expect(
        service.sendEmailOtp({ uid: 'fb-1', phone: '+919876543210', provider: 'phone' }, 'taken@example.com'),
      ).rejects.toThrow(ConflictException);

      prisma.user.findFirst.mockResolvedValue(null);
      fbAuthMock.getUserByEmail.mockResolvedValue({ uid: 'fb-other' });
      await expect(
        service.sendEmailOtp({ uid: 'fb-1', phone: '+919876543210', provider: 'phone' }, 'fb@example.com'),
      ).rejects.toThrow(ConflictException);

      fbAuthMock.getUserByEmail.mockRejectedValue({ code: 'auth/user-not-found' });
      const sent = await service.sendEmailOtp(
        { uid: 'fb-1', phone: '+919876543210', provider: 'phone' },
        '  NewUser@Example.com ',
      );
      expect(sent.cooldownSeconds).toBe(45);
      expect(mockMailService.sendEmailVerificationOtp).toHaveBeenCalledTimes(1);

      await expect(
        service.sendEmailOtp({ uid: 'fb-1', phone: '+919876543210', provider: 'phone' }, 'newuser@example.com'),
      ).rejects.toThrow(HttpException);
    });

    it('verifyEmailOtp checks OTP hash, updates Firebase emailVerified=true, upgrades Meetday User name, and locks email', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: 'u-1', firstName: 'Meetday', lastName: 'User' });
      prisma.user.findFirst.mockResolvedValue(null);
      fbAuthMock.getUserByEmail.mockRejectedValue({ code: 'auth/user-not-found' });
      fbAuthMock.updateUser.mockResolvedValue({});

      const otp = '482910';
      const hash = crypto.createHash('sha256').update(otp).digest('hex');
      redisMock._store.set('email_otp:code:u-1:newuser@example.com', { hash, attempts: 0 });

      await expect(
        service.verifyEmailOtp(
          { uid: 'fb-1', phone: '+919876543210', provider: 'phone' },
          'newuser@example.com',
          '000000',
        ),
      ).rejects.toThrow(BadRequestException);

      const res = await service.verifyEmailOtp(
        { uid: 'fb-1', phone: '+919876543210', provider: 'phone' },
        'newuser@example.com',
        otp,
        'Adrita Guha',
      );
      expect(res).toEqual({ verified: true, email: 'newuser@example.com' });
      expect(fbAuthMock.updateUser).toHaveBeenCalledWith('fb-1', {
        email: 'newuser@example.com',
        emailVerified: true,
      });
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'u-1' },
        data: { email: 'newuser@example.com', firstName: 'Adrita', lastName: 'Guha' },
      });
    });

    it('getMe reports emailVerified and phoneVerified accurately when tokenUser is provided', async () => {
      prisma.user.findUnique.mockResolvedValue({
        ...createdUser,
        phone: '+919876543210',
        userProfile: null,
        adminRole: null,
        hostProfile: null,
        brandProfile: null,
        spaceProfile: null,
        attendeeProfile: null,
      });

      const res = await service.getMe('firebase-uid-1', {
        phone: '+919876543210',
        emailVerified: true,
        provider: 'google.com',
      });
      expect(res).toMatchObject({
        emailVerified: true,
        phoneVerified: true,
        authProvider: 'google.com',
      });
    });
  });
});
