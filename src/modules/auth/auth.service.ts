import * as crypto from 'crypto';
import * as firebaseAdmin from 'firebase-admin';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';
import { ConsentType, Gender, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import { CryptoService } from '../../common/crypto/crypto.service';
import { RedisService } from '../../common/redis/redis.service';
import { MailService } from '../../common/mail/mail.service';
import { ConsentService } from '../consent/consent.service';
import { RegisterDto } from './dto/register.dto';
import { CompleteProfileDto } from './dto/complete-profile.dto';
import { ADMIN_ALERT_EMAILS } from '../../common/mail/admin-recipients.constant';
import { TeamAccessService } from '../../common/team-access/team-access.service';
import { NotificationsService } from '../notifications/notifications.service';

export interface TokenUser {
  uid: string;
  email?: string;
  phone?: string;
  displayName?: string;  // from Google / Apple token
  avatarUrl?: string;    // from Google / Apple token
  provider: string;
  emailVerified?: boolean;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storageService: StorageService,
    private readonly cryptoService: CryptoService,
    private readonly consentService: ConsentService,
    @InjectQueue('mail') private readonly mailQueue: Queue,
    private readonly teamAccessService: TeamAccessService,
    private readonly notificationsService: NotificationsService,
    @Optional() private readonly redis?: RedisService,
    @Optional() private readonly mailService?: MailService,
  ) {}

  // Notifies all admins (bell icon) when someone joins a Brand/Community as a team member —
  // so admins have visibility into team growth without having to open each profile individually.
  private async notifyAdminsOfTeamJoin(
    kind: 'HOST' | 'BRAND',
    profileId: string,
    memberUserId: string,
    isCrossContextJoin = false,
  ): Promise<void> {
    const [member, accountName, admins] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: memberUserId }, select: { firstName: true, lastName: true, email: true } }),
      kind === 'HOST'
        ? this.prisma.hostProfile
            .findUnique({ where: { id: profileId }, select: { communityName: true, displayName: true } })
            .then((p) => p?.communityName || p?.displayName || 'the community')
        : this.prisma.brandProfile
            .findUnique({ where: { id: profileId }, select: { brandName: true } })
            .then((p) => p?.brandName || 'the brand'),
      this.prisma.user.findMany({
        where: { isActive: true, role: { name: { in: ['SUPER_ADMIN', 'CITY_ADMIN', 'MODERATOR'] } } },
        select: { id: true },
      }),
    ]);
    // A cross-context join (e.g. an existing HOST-registered identity accepting a BRAND team
    // invite) shares ONE `firstName`/`lastName` across both contexts — asserting it here would
    // surface a name tied to an unrelated account type, so fall back to a neutral label instead.
    const memberName = isCrossContextJoin
      ? (member?.email?.split('@')[0] ?? 'A new member')
      : (member ? `${member.firstName} ${member.lastName}`.trim() || 'A new member' : 'A new member');

    await Promise.allSettled(
      admins.map((admin) =>
        this.notificationsService.create(
          admin.id,
          kind === 'HOST' ? 'community_member_joined' : 'brand_member_joined',
          'New team member joined',
          `${memberName} joined ${accountName} as a team member.`,
          { profileId },
        ),
      ),
    );
  }

  // Pre-registration check — lets the onboarding UI skip the full "set up your profile" form
  // and show a simple "join <accountName>" screen instead, when this email already has a
  // pending team invite waiting.
  async checkPendingInvite(email: string | undefined, accountType: 'HOST' | 'BRAND') {
    if (!email) return { matched: false as const };
    if (accountType === 'HOST') return this.teamAccessService.checkPendingHostInvite(email);
    return this.teamAccessService.checkPendingBrandInvite(email);
  }

  async register(tokenUser: TokenUser, dto: RegisterDto) {
    // Pass `deletedAt: undefined` as an explicit own property to bypass the soft-delete
    // middleware (which uses hasOwnProperty to detect the bypass signal). Prisma ignores
    // undefined values in queries, so this returns all users — active and soft-deleted.
    // We must check both: a soft-deleted account still holds the firebaseUid unique
    // constraint at the DB level and a create would fail if we miss it.
    const existing = await this.prisma.user.findUnique({
      where: { firebaseUid: tokenUser.uid },
      include: {
        hostProfile: { select: { id: true } },
        brandProfile: { select: { id: true } },
        spaceProfile: { select: { id: true } },
      },
    });

    // A single Firebase identity (host/brand/spaces/admin) can hold host, brand, spaces, and admin access at
    // once — if this account already exists (e.g. as HOST or an admin), a HOST/BRAND/SPACE signup
    // attaches the missing profile onto the SAME user row instead of being rejected outright.
    // Re-registering for a profile type they already have (or a plain USER re-register) is
    // still a conflict.
    if (existing) {
      const existingEmail = existing.email ?? tokenUser.email;

      if (dto.accountType === 'HOST' && !existing.hostProfile) {
        const pendingHostInvite = existingEmail ? await this.teamAccessService.matchPendingHostInvite(existingEmail) : null;
        if (pendingHostInvite) {
          await this.teamAccessService.attachUserToHostInvite(pendingHostInvite.id, existing.id);
          void this.notifyAdminsOfTeamJoin('HOST', pendingHostInvite.hostProfileId, existing.id, true).catch(() => {});
          return this.loadUserWithHostProfile(existing.id, pendingHostInvite.hostProfileId);
        }
        return this.attachHostProfile(existing.id, dto);
      }
      if (dto.accountType === 'BRAND' && !existing.brandProfile) {
        const pendingBrandInvite = existingEmail ? await this.teamAccessService.matchPendingBrandInvite(existingEmail) : null;
        if (pendingBrandInvite) {
          await this.teamAccessService.attachUserToBrandInvite(pendingBrandInvite.id, existing.id);
          void this.notifyAdminsOfTeamJoin('BRAND', pendingBrandInvite.brandProfileId, existing.id, true).catch(() => {});
          return this.loadUserWithBrandProfile(existing.id, pendingBrandInvite.brandProfileId);
        }
        return this.attachBrandProfile(existing.id, dto);
      }
      if ((dto.accountType === 'SPACE' || dto.accountType === 'SPACE_PARTNER') && !existing.spaceProfile) {
        return this.attachSpaceProfile(existing.id, dto);
      }
      throw new ConflictException('User already registered');
    }

    // Resolve identity fields — token is authoritative for email/phone/avatar
    const resolved = this.resolveIdentity(tokenUser, dto);

    // Email-match team invite: if this email has a PENDING invite to an existing Brand/Host
    // (Community) account, join that account as a full-access team member instead of creating
    // a brand-new profile — regardless of what hostType/brandName etc. was submitted.
    const pendingHostInvite =
      dto.accountType === 'HOST' && resolved.email ? await this.teamAccessService.matchPendingHostInvite(resolved.email) : null;
    const pendingBrandInvite =
      dto.accountType === 'BRAND' && resolved.email ? await this.teamAccessService.matchPendingBrandInvite(resolved.email) : null;

    let result: { id: string };
    try {
      if (pendingHostInvite) {
        result = await this.joinAsHostTeamMember(tokenUser.uid, resolved, pendingHostInvite);
        void this.notifyAdminsOfTeamJoin('HOST', pendingHostInvite.hostProfileId, result.id).catch(() => {});
      } else if (pendingBrandInvite) {
        result = await this.joinAsBrandTeamMember(tokenUser.uid, resolved, pendingBrandInvite);
        void this.notifyAdminsOfTeamJoin('BRAND', pendingBrandInvite.brandProfileId, result.id).catch(() => {});
      } else if (dto.accountType === 'HOST') {
        result = await this.registerHost(tokenUser.uid, resolved, dto);
      } else if (dto.accountType === 'BRAND') {
        result = await this.registerBrand(tokenUser.uid, resolved, dto);
      } else if (dto.accountType === 'SPACE' || dto.accountType === 'SPACE_PARTNER') {
        result = await this.registerSpace(tokenUser.uid, resolved, dto);
      } else {
        const userRole = await this.prisma.role.findUniqueOrThrow({ where: { name: 'USER' } });

        result = await this.prisma.user.create({
          data: {
            firebaseUid: tokenUser.uid,
            email: resolved.email,
            phone: resolved.phone,
            firstName: resolved.firstName,
            lastName: resolved.lastName,
            avatarUrl: resolved.avatarUrl,
            roleId: userRole.id,
            ...(dto.vibeType || dto.socialStyle
              ? {
                  attendeeProfile: {
                    create: {
                      vibeType: dto.vibeType,
                      socialStyle: dto.socialStyle,
                    },
                  },
                }
              : {}),
            ...(dto.interests?.length
              ? {
                  interestAffinities: {
                    createMany: {
                      data: dto.interests.map(({ interestId, affinity }) => ({
                        interestId,
                        affinity,
                      })),
                    },
                  },
                }
              : {}),
          },
          select: {
            id: true,
            email: true,
            phone: true,
            firstName: true,
            lastName: true,
            avatarUrl: true,
            isActive: true,
            role: { select: { name: true } },
            createdAt: true,
          },
        });
      }
    } catch (err) {
      this.handleUserCreateConflict(err);
    }

    void Promise.all([
      this.consentService.grantConsent({ userId: result.id, consentType: ConsentType.TERMS_OF_SERVICE }),
      this.consentService.grantConsent({ userId: result.id, consentType: ConsentType.PRIVACY_POLICY }),
    ]).catch(() => {});

    // Claim past group-booking attendee rows that match this email, so the new
    // account's event history feeds the social graph.
    if (resolved.email) {
      void this.prisma.orderAttendee
        .updateMany({
          where: { userId: null, email: resolved.email },
          data: { userId: result.id },
        })
        .catch(() => {});
    }

    return result;
  }

  private handleUserCreateConflict(err: unknown): never {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const target = (err.meta?.target as string[] | undefined) ?? [];
      if (target.includes('email')) {
        throw new ConflictException('An account with this email already exists');
      }
      if (target.includes('phone')) {
        throw new ConflictException('An account with this phone number already exists');
      }
      throw new ConflictException('User already registered');
    }
    throw err;
  }

  // Emails the fixed admin-alert recipient list about a new host/brand signup.
  private notifyAdminsOfNewSignup(
    jobName: 'host-welcome' | 'brand-welcome',
    data: Record<string, string | undefined>,
  ) {
    for (const to of ADMIN_ALERT_EMAILS) {
      void this.mailQueue
        .add(jobName, { to, ...data })
        .catch((err) => this.logger.error(`Failed to enqueue ${jobName} mail job`, err));
    }
  }

  private async registerHost(
    firebaseUid: string,
    resolved: ResolvedIdentity,
    dto: RegisterDto,
  ) {
    if (!resolved.email) {
      throw new BadRequestException(
        'email is required for host registration. Phone-OTP sign-ups must include an email in the request body.',
      );
    }
    if (!dto.hostType) {
      throw new BadRequestException('hostType is required when registering as a host');
    }

    const validCategories = await this.prisma.category.findMany({
      where: { id: { in: dto.categoryIds ?? [] } },
      select: { id: true },
    });
    if (validCategories.length !== (dto.categoryIds?.length ?? 0)) {
      throw new BadRequestException('One or more categoryIds are invalid');
    }

    const hostRole = await this.prisma.role.findUniqueOrThrow({ where: { name: 'HOST' } });

    const result = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          firebaseUid,
          email: resolved.email,
          phone: resolved.phone,
          firstName: resolved.firstName,
          lastName: resolved.lastName,
          avatarUrl: resolved.avatarUrl,
          roleId: hostRole.id,
        },
        select: {
          id: true,
          email: true,
          phone: true,
          firstName: true,
          lastName: true,
          avatarUrl: true,
          isActive: true,
          role: { select: { name: true } },
          createdAt: true,
        },
      });

      const hostProfile = await tx.hostProfile.create({
        data: {
          userId: user.id,
          hostType: dto.hostType,
          gender: dto.gender,
          displayName: dto.displayName,
          legalName: dto.legalName,
          communityName: dto.communityName,
          panEncrypted: dto.pan ? this.cryptoService.encrypt(dto.pan) : undefined,
          hostBio: dto.hostBio,
          tagline: dto.tagline,
          languages: dto.languages ?? [],
          yearsOfExperience: dto.yearsOfExperience,
          totalEventsPreviouslyHosted: dto.totalEventsPreviouslyHosted,
          operatingCities: dto.operatingCities ?? [],
          portfolioLinks: dto.portfolioLinks ?? [],
          socialLinks: dto.socialLinks
            ? JSON.parse(JSON.stringify(dto.socialLinks))
            : undefined,
          kycStatus: 'NOT_SUBMITTED',
          // Hosts no longer require manual admin approval before they can act (e.g. raise a
          // sponsorship proposal) — approved immediately at signup.
          approvalStatus: 'APPROVED',
          currentPlan: 'DISCOVER',
          categories: {
            create: (dto.categoryIds ?? []).map((categoryId) => ({ categoryId })),
          },
          ...(dto.address && {
            address: { create: dto.address },
          }),
        },
        include: {
          categories: { include: { category: true } },
          address: true,
        },
      });

      return { ...user, hostProfile };
    });

    void this.notifyAdminsOfNewSignup('host-welcome', { hostName: result.firstName, hostEmail: result.email });

    return result;
  }

  private async validateCategoryIds(categoryIds?: string[]) {
    if (!categoryIds?.length) return;
    const validCategories = await this.prisma.category.findMany({
      where: { id: { in: categoryIds } },
      select: { id: true },
    });
    if (validCategories.length !== categoryIds.length) {
      throw new BadRequestException('One or more categoryIds are invalid');
    }
  }

  private async registerBrand(
    firebaseUid: string,
    resolved: ResolvedIdentity,
    dto: RegisterDto,
  ) {
    if (!resolved.email) {
      throw new BadRequestException(
        'email is required for brand registration. Phone-OTP sign-ups must include an email in the request body.',
      );
    }
    await this.validateCategoryIds(dto.categoryIds);

    const brandRole = await this.prisma.role.findUniqueOrThrow({ where: { name: 'BRAND' } });

    const result = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          firebaseUid,
          email: resolved.email,
          phone: resolved.phone,
          firstName: resolved.firstName,
          lastName: resolved.lastName,
          avatarUrl: resolved.avatarUrl,
          roleId: brandRole.id,
        },
        select: {
          id: true,
          email: true,
          phone: true,
          firstName: true,
          lastName: true,
          avatarUrl: true,
          isActive: true,
          role: { select: { name: true } },
          createdAt: true,
        },
      });

      const brandProfile = await tx.brandProfile.create({
        data: {
          userId: user.id,
          brandName: dto.brandName ?? '',
          socialLinks: dto.socialLinks ? JSON.parse(JSON.stringify(dto.socialLinks)) : undefined,
          categories: {
            create: (dto.categoryIds ?? []).map((categoryId) => ({ categoryId })),
          },
        },
      });

      return { ...user, brandProfile };
    });

    void this.notifyAdminsOfNewSignup('brand-welcome', { brandName: result.brandProfile.brandName, brandEmail: result.email });

    return result;
  }

  // Re-fetches an already-existing user together with the (existing, shared) host/brand
  // profile they've just been attached to as a team member — used both for a brand-new
  // signup that matched a pending invite and for an EXISTING user (already has a plain USER
  // or admin account) whose email matched one.
  private async loadUserWithHostProfile(userId: string, hostProfileId: string) {
    const [user, hostProfile] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: {
          id: true,
          email: true,
          phone: true,
          firstName: true,
          lastName: true,
          avatarUrl: true,
          isActive: true,
          role: { select: { name: true } },
          createdAt: true,
        },
      }),
      this.prisma.hostProfile.findUniqueOrThrow({
        where: { id: hostProfileId },
        include: { categories: { include: { category: true } }, address: true },
      }),
    ]);
    return { ...user, hostProfile };
  }

  private async loadUserWithBrandProfile(userId: string, brandProfileId: string) {
    const [user, brandProfile] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: {
          id: true,
          email: true,
          phone: true,
          firstName: true,
          lastName: true,
          avatarUrl: true,
          isActive: true,
          role: { select: { name: true } },
          createdAt: true,
        },
      }),
      this.prisma.brandProfile.findUniqueOrThrow({ where: { id: brandProfileId } }),
    ]);
    return { ...user, brandProfile };
  }

  // Joins an EXISTING HostProfile as a full-access team member instead of creating a new one —
  // used when the signing-up email matches a PENDING HostTeamMember invite. hostType/
  // communityName/etc. from the request are ignored: the profile already exists.
  private async joinAsHostTeamMember(
    firebaseUid: string,
    resolved: ResolvedIdentity,
    invite: { id: string; hostProfileId: string },
  ) {
    const hostRole = await this.prisma.role.findUniqueOrThrow({ where: { name: 'HOST' } });

    const result = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          firebaseUid,
          email: resolved.email,
          phone: resolved.phone,
          firstName: resolved.firstName,
          lastName: resolved.lastName,
          avatarUrl: resolved.avatarUrl,
          gender: resolved.gender,
          roleId: hostRole.id,
          // Invited team members skip the normal onboarding form entirely (they're just
          // attached to an existing HostProfile) — force a details-completion step so they
          // don't land on the dashboard with a Google-token name and no phone/gender on file.
          mustCompleteProfile: true,
        },
        select: {
          id: true,
          email: true,
          phone: true,
          firstName: true,
          lastName: true,
          avatarUrl: true,
          isActive: true,
          mustCompleteProfile: true,
          role: { select: { name: true } },
          createdAt: true,
        },
      });

      await tx.hostTeamMember.update({
        where: { id: invite.id },
        data: { userId: user.id, status: 'ACTIVE', joinedAt: new Date() },
      });

      const hostProfile = await tx.hostProfile.findUniqueOrThrow({
        where: { id: invite.hostProfileId },
        include: { categories: { include: { category: true } }, address: true },
      });

      return { ...user, hostProfile };
    });

    return result;
  }

  // Joins an EXISTING BrandProfile as a full-access team member — mirrors joinAsHostTeamMember.
  private async joinAsBrandTeamMember(
    firebaseUid: string,
    resolved: ResolvedIdentity,
    invite: { id: string; brandProfileId: string },
  ) {
    const brandRole = await this.prisma.role.findUniqueOrThrow({ where: { name: 'BRAND' } });

    const result = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          firebaseUid,
          email: resolved.email,
          phone: resolved.phone,
          firstName: resolved.firstName,
          lastName: resolved.lastName,
          avatarUrl: resolved.avatarUrl,
          gender: resolved.gender,
          roleId: brandRole.id,
          // Same rationale as joinAsHostTeamMember — force the details-completion step.
          mustCompleteProfile: true,
        },
        select: {
          id: true,
          email: true,
          phone: true,
          firstName: true,
          lastName: true,
          avatarUrl: true,
          isActive: true,
          mustCompleteProfile: true,
          role: { select: { name: true } },
          createdAt: true,
        },
      });

      await tx.brandTeamMember.update({
        where: { id: invite.id },
        data: { userId: user.id, status: 'ACTIVE', joinedAt: new Date() },
      });

      const brandProfile = await tx.brandProfile.findUniqueOrThrow({ where: { id: invite.brandProfileId } });

      return { ...user, brandProfile };
    });

    return result;
  }

  // Attaches a HostProfile to an EXISTING user (e.g. an already-registered BRAND or admin
  // account) — the user's primary `role` is left untouched; HOST access is then granted via
  // hostProfile existence (see RolesGuard).
  private async attachHostProfile(userId: string, dto: RegisterDto) {
    if (!dto.hostType) {
      throw new BadRequestException('hostType is required when registering as a host');
    }

    const validCategories = await this.prisma.category.findMany({
      where: { id: { in: dto.categoryIds ?? [] } },
      select: { id: true },
    });
    if (validCategories.length !== (dto.categoryIds?.length ?? 0)) {
      throw new BadRequestException('One or more categoryIds are invalid');
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: {
          id: true,
          email: true,
          phone: true,
          firstName: true,
          lastName: true,
          avatarUrl: true,
          isActive: true,
          role: { select: { name: true } },
          createdAt: true,
        },
      });

      const hostProfile = await tx.hostProfile.create({
        data: {
          userId,
          hostType: dto.hostType,
          gender: dto.gender,
          displayName: dto.displayName,
          legalName: dto.legalName,
          communityName: dto.communityName,
          panEncrypted: dto.pan ? this.cryptoService.encrypt(dto.pan) : undefined,
          hostBio: dto.hostBio,
          tagline: dto.tagline,
          languages: dto.languages ?? [],
          yearsOfExperience: dto.yearsOfExperience,
          totalEventsPreviouslyHosted: dto.totalEventsPreviouslyHosted,
          operatingCities: dto.operatingCities ?? [],
          portfolioLinks: dto.portfolioLinks ?? [],
          socialLinks: dto.socialLinks ? JSON.parse(JSON.stringify(dto.socialLinks)) : undefined,
          kycStatus: 'NOT_SUBMITTED',
          approvalStatus: 'APPROVED',
          currentPlan: 'DISCOVER',
          categories: {
            create: (dto.categoryIds ?? []).map((categoryId) => ({ categoryId })),
          },
          ...(dto.address && {
            address: { create: dto.address },
          }),
        },
        include: {
          categories: { include: { category: true } },
          address: true,
        },
      });

      return { ...user, hostProfile };
    });

    void this.notifyAdminsOfNewSignup('host-welcome', { hostName: result.firstName, hostEmail: result.email });

    return result;
  }

  // Attaches a BrandProfile to an EXISTING user (e.g. an already-registered HOST or admin
  // account) — mirrors attachHostProfile above.
  private async attachBrandProfile(userId: string, dto: RegisterDto) {
    await this.validateCategoryIds(dto.categoryIds);

    const result = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: {
          id: true,
          email: true,
          phone: true,
          firstName: true,
          lastName: true,
          avatarUrl: true,
          isActive: true,
          role: { select: { name: true } },
          createdAt: true,
        },
      });

      const brandProfile = await tx.brandProfile.create({
        data: {
          userId,
          brandName: dto.brandName ?? '',
          socialLinks: dto.socialLinks ? JSON.parse(JSON.stringify(dto.socialLinks)) : undefined,
          categories: {
            create: (dto.categoryIds ?? []).map((categoryId) => ({ categoryId })),
          },
        },
      });

      return { ...user, brandProfile };
    });

    void this.notifyAdminsOfNewSignup('brand-welcome', { brandName: result.brandProfile.brandName, brandEmail: result.email });

    return result;
  }

  // Registers a new user with a SpaceProfile (SPACE_PARTNER role)
  private async registerSpace(firebaseUid: string, resolved: ResolvedIdentity, dto: RegisterDto) {
    let spaceRole = await this.prisma.role.findUnique({ where: { name: 'SPACE_PARTNER' } });
    if (!spaceRole) {
      try {
        spaceRole = await this.prisma.role.create({
          data: { name: 'SPACE_PARTNER', description: 'Space Partner / Venue Partner' },
        });
      } catch {
        spaceRole = await this.prisma.role.findFirst({
          where: { name: { in: ['SPACE_PARTNER', 'USER'] } },
        });
        if (!spaceRole) {
          throw new BadRequestException('Role not found for registration');
        }
      }
    }

    const businessName = dto.businessName ?? dto.venueChainName ?? '';
    const phone = dto.phone ?? resolved.phone;

    const result = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          firebaseUid,
          email: resolved.email,
          phone: phone,
          firstName: resolved.firstName,
          lastName: resolved.lastName,
          avatarUrl: resolved.avatarUrl,
          gender: resolved.gender,
          roleId: spaceRole.id,
        },
        select: {
          id: true,
          email: true,
          phone: true,
          firstName: true,
          lastName: true,
          avatarUrl: true,
          isActive: true,
          mustCompleteProfile: true,
          role: { select: { name: true } },
          createdAt: true,
        },
      });

      const spaceProfile = await tx.spaceProfile.create({
        data: {
          userId: user.id,
          businessName,
          operatingCities: dto.operatingCities ?? [],
          phone,
        },
      });

      return { ...user, spaceProfile };
    });

    return result;
  }

  // Attaches a SpaceProfile to an EXISTING user (e.g. an already-registered HOST or BRAND account)
  private async attachSpaceProfile(userId: string, dto: RegisterDto) {
    const businessName = dto.businessName ?? dto.venueChainName ?? '';

    const result = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: {
          id: true,
          email: true,
          phone: true,
          firstName: true,
          lastName: true,
          avatarUrl: true,
          isActive: true,
          role: { select: { name: true } },
          createdAt: true,
        },
      });

      if (dto.phone && !user.phone) {
        await tx.user.update({
          where: { id: userId },
          data: { phone: dto.phone },
        });
        user.phone = dto.phone;
      }

      const spaceProfile = await tx.spaceProfile.create({
        data: {
          userId,
          businessName,
          operatingCities: dto.operatingCities ?? [],
          phone: dto.phone ?? user.phone,
        },
      });

      return { ...user, spaceProfile };
    });

    return result;
  }

  /**
   * Resolves user identity from token + body.
   * Token fields are authoritative; body fills in what the token doesn't provide.
   * Throws if the minimum required fields cannot be satisfied.
   */
  private resolveIdentity(tokenUser: TokenUser, dto: RegisterDto): ResolvedIdentity {
    // Token email is always authoritative (verified by Firebase).
    // dto.email is accepted as fallback for phone-OTP sign-ups where the token carries no email.
    const email = tokenUser.email ?? dto.email ?? undefined;
    // Phone from token (verified by Firebase) takes priority over body
    const phone = tokenUser.phone ?? dto.phone ?? undefined;

    if (!email && !phone) {
      throw new UnprocessableEntityException(
        'Could not determine a contact method. The Firebase token contains neither an email nor a phone number.',
      );
    }

    // For Google/Apple, split token displayName as firstName/lastName fallback
    let firstName = dto.firstName;
    let lastName = dto.lastName;

    if ((!firstName || !lastName) && tokenUser.displayName) {
      const parts = tokenUser.displayName.trim().split(/\s+/);
      firstName = firstName ?? parts[0] ?? 'User';
      lastName = lastName ?? (parts.length > 1 ? parts.slice(1).join(' ') : parts[0]);
    }

    if (!firstName || !lastName) {
      throw new BadRequestException(
        'firstName and lastName are required for email/password and phone sign-up.',
      );
    }

    return {
      email,
      phone,
      firstName,
      lastName,
      avatarUrl: tokenUser.avatarUrl ?? undefined,
      gender: dto.gender,
    };
  }

  async activateAccount(firebaseUid: string) {
    const user = await this.prisma.user.findUnique({ where: { firebaseUid } });

    if (!user) {
      throw new NotFoundException('User not found. Please register first.');
    }

    // A pending SECONDARY admin grant (existing HOST/BRAND/USER account invited as an admin —
    // see AdminService.inviteAdmin) is confirmed here too: clicking the same reset-password
    // link and setting a password is the "accept" action, promoting pendingAdminRoleId to the
    // real adminRoleId. Their existing account's isActive/mustCompleteProfile are untouched.
    if (user.pendingAdminRoleId) {
      return this.prisma.user.update({
        where: { firebaseUid },
        data: { adminRoleId: user.pendingAdminRoleId, pendingAdminRoleId: null },
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          isActive: true,
          mustCompleteProfile: true,
          role: { select: { name: true } },
          updatedAt: true,
        },
      });
    }

    if (!user.mustCompleteProfile) {
      throw new BadRequestException('Account is already active.');
    }

    return this.prisma.user.update({
      where: { firebaseUid },
      data: {
        isActive: true,
        mustCompleteProfile: false,
      },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        isActive: true,
        mustCompleteProfile: true,
        role: { select: { name: true } },
        updatedAt: true,
      },
    });
  }

  async completeProfile(firebaseUid: string, dto: CompleteProfileDto) {
    const user = await this.prisma.user.findUnique({ where: { firebaseUid } });

    if (!user) {
      throw new NotFoundException('User not found. Please register first.');
    }
    if (!user.mustCompleteProfile) {
      throw new BadRequestException('Profile already complete');
    }

    return this.prisma.user.update({
      where: { firebaseUid },
      data: {
        firstName: dto.firstName,
        lastName: dto.lastName,
        phone: dto.phone,
        gender: dto.gender,
        isActive: true,
        mustCompleteProfile: false,
      },
      select: {
        id: true,
        email: true,
        phone: true,
        firstName: true,
        lastName: true,
        avatarUrl: true,
        isActive: true,
        mustCompleteProfile: true,
        role: { select: { name: true } },
        createdAt: true,
        updatedAt: true,
      },
    });
  }

  async getMe(firebaseUid: string) {
    const user = await this.prisma.user.findUnique({
      where: { firebaseUid },
      select: {
        id: true,
        email: true,
        phone: true,
        firstName: true,
        lastName: true,
        avatarUrl: true,
        isActive: true,
        mustCompleteProfile: true,
        role: { select: { name: true } },
        adminRole: { select: { name: true } },
        hostProfile: { select: { id: true } },
        brandProfile: { select: { id: true } },
        spaceProfile: { select: { id: true } },
        attendeeProfile: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found. Please register first.');
    }

    // `role` stays whichever account type was registered first (for back-compat with existing
    // frontend checks); `hasHostAccess`/`hasBrandAccess`/`hasSpaceAccess`/`adminRole` expose the full picture for
    // a single identity that holds host, brand, space, and/or admin access at once.
    const { hostProfile, brandProfile, spaceProfile, adminRole, ...rest } = user;

    // A team member (invited via Team-Access) has access to an EXISTING host/brand profile
    // without owning one themselves — `!!hostProfile`/`!!brandProfile` alone missed that,
    // making every invited member's login/signup flow think they had no account at all.
    const [hostProfileIds, brandProfileIds] = await Promise.all([
      hostProfile ? Promise.resolve([hostProfile.id]) : this.teamAccessService.getHostProfileIds(user.id),
      brandProfile ? Promise.resolve([brandProfile.id]) : this.teamAccessService.getBrandProfileIds(user.id),
    ]);

    return {
      ...rest,
      hasHostAccess: hostProfileIds.length > 0,
      hasBrandAccess: brandProfileIds.length > 0,
      hasSpaceAccess: !!spaceProfile,
      adminRole: adminRole?.name ?? null,
      avatarUrl: user.avatarUrl
        ? await this.storageService.getPresignedDownloadUrl(user.avatarUrl)
        : null,
    };
  }

  private normalizeE164Phone(raw?: string | null): string | null {
    if (!raw) return null;
    const compact = raw.trim().replace(/[\s\-()]/g, '');
    return /^\+[1-9]\d{6,14}$/.test(compact) ? compact : null;
  }

  private hashOtp(otp: string): string {
    return crypto.createHash('sha256').update(otp).digest('hex');
  }

  private maskEmail(email: string): string {
    const [local, domain] = email.split('@');
    if (!domain) return email;
    const visible = local.length <= 2 ? local[0] ?? '' : local.slice(0, 2);
    return `${visible}***@${domain}`;
  }

  private maskPhone(phone: string): string {
    if (phone.length <= 4) return phone;
    return `${phone.slice(0, 3)}••••${phone.slice(-4)}`;
  }

  private async ensureTicketedUserAndProfile(tokenUser: TokenUser, fullName?: string) {
    const tokenEmail =
      tokenUser.emailVerified && tokenUser.email ? tokenUser.email.trim().toLowerCase() : null;
    const tokenPhone = this.normalizeE164Phone(tokenUser.phone);

    // Enforce uniqueness strictly across ticketed_buyer_profiles BEFORE creating or linking,
    // so entity accounts (HOST/BRAND/SPACE) using the same email or phone are ignored while
    // duplicate ticketing registrations using another login method are cleanly blocked.
    if (tokenEmail) {
      const emailOwner = await this.prisma.ticketedBuyerProfile.findUnique({
        where: { verifiedEmail: tokenEmail },
        select: {
          userId: true,
          verifiedPhone: true,
          user: { select: { firebaseUid: true } },
        },
      });
      if (emailOwner && emailOwner.user.firebaseUid !== tokenUser.uid) {
        const phoneHint = emailOwner.verifiedPhone
          ? ` (with phone ${this.maskPhone(emailOwner.verifiedPhone)})`
          : '';
        throw new ConflictException(
          `This email is already registered for ticketing${phoneHint}. Please sign in with that phone number instead.`,
        );
      }
    }

    if (tokenPhone) {
      const phoneOwner = await this.prisma.ticketedBuyerProfile.findUnique({
        where: { verifiedPhone: tokenPhone },
        select: {
          userId: true,
          verifiedEmail: true,
          user: { select: { firebaseUid: true } },
        },
      });
      if (phoneOwner && phoneOwner.user.firebaseUid !== tokenUser.uid) {
        const emailHint = phoneOwner.verifiedEmail
          ? ` under ${this.maskEmail(phoneOwner.verifiedEmail)}`
          : '';
        throw new ConflictException(
          `This phone number is already registered for ticketing${emailHint}. Please sign in with that account instead.`,
        );
      }
    }

    let user = await this.prisma.user.findUnique({
      where: { firebaseUid: tokenUser.uid },
      select: { id: true, firstName: true, lastName: true, email: true, phone: true },
    });

    if (!user) {
      const userRole = await this.prisma.role.findUniqueOrThrow({ where: { name: 'USER' } });
      const rawName = fullName?.trim() || tokenUser.displayName?.trim() || '';
      const nameParts = rawName.split(/\s+/).filter(Boolean);
      const firstName = (nameParts[0] || tokenEmail?.split('@')[0] || 'Meetday').slice(0, 50);
      const lastName = (nameParts.slice(1).join(' ') || 'User').slice(0, 50);

      // Only persist email/phone onto shared `users` when unused by existing entity rows so
      // creating a ticketing entry never clashes with Community/Brand/Space accounts.
      const [emailTakenInUsers, phoneTakenInUsers] = await Promise.all([
        tokenEmail
          ? this.prisma.user.findFirst({ where: { email: tokenEmail, deletedAt: null }, select: { id: true } })
          : Promise.resolve(null),
        tokenPhone
          ? this.prisma.user.findFirst({ where: { phone: tokenPhone, deletedAt: null }, select: { id: true } })
          : Promise.resolve(null),
      ]);

      try {
        user = await this.prisma.user.create({
          data: {
            firebaseUid: tokenUser.uid,
            email: emailTakenInUsers ? null : tokenEmail,
            phone: phoneTakenInUsers ? null : tokenPhone,
            firstName,
            lastName,
            avatarUrl: tokenUser.avatarUrl ?? null,
            roleId: userRole.id,
          },
          select: { id: true, firstName: true, lastName: true, email: true, phone: true },
        });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          const raced = await this.prisma.user.findUnique({
            where: { firebaseUid: tokenUser.uid },
            select: { id: true, firstName: true, lastName: true, email: true, phone: true },
          });
          if (raced) {
            user = raced;
          } else {
            user = await this.prisma.user.create({
              data: {
                firebaseUid: tokenUser.uid,
                email: null,
                phone: null,
                firstName,
                lastName,
                avatarUrl: tokenUser.avatarUrl ?? null,
                roleId: userRole.id,
              },
              select: { id: true, firstName: true, lastName: true, email: true, phone: true },
            });
          }
        } else {
          throw err;
        }
      }
    }

    const userFullName = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
    const cleanUserFullName =
      userFullName && userFullName !== 'Meetday User' ? userFullName : null;
    const seedFullName =
      fullName?.trim() || cleanUserFullName || tokenUser.displayName?.trim() || null;

    let tp = await this.prisma.ticketedBuyerProfile.findUnique({
      where: { userId: user.id },
    });

    if (!tp) {
      try {
        tp = await this.prisma.ticketedBuyerProfile.create({
          data: {
            userId: user.id,
            verifiedEmail: tokenEmail,
            emailVerifiedAt: tokenEmail ? new Date() : null,
            verifiedPhone: tokenPhone,
            phoneVerifiedAt: tokenPhone ? new Date() : null,
            fullName: seedFullName,
          },
        });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          throw new ConflictException(
            'This email or phone number is already registered for ticketing under another account.',
          );
        }
        throw err;
      }
    } else {
      const updates: {
        verifiedEmail?: string;
        emailVerifiedAt?: Date;
        verifiedPhone?: string;
        phoneVerifiedAt?: Date;
        fullName?: string;
      } = {};
      if (!tp.verifiedEmail && tokenEmail) {
        updates.verifiedEmail = tokenEmail;
        updates.emailVerifiedAt = new Date();
      }
      if (!tp.verifiedPhone && tokenPhone) {
        updates.verifiedPhone = tokenPhone;
        updates.phoneVerifiedAt = new Date();
      }
      if (!tp.fullName && seedFullName) {
        updates.fullName = seedFullName;
      }
      if (Object.keys(updates).length > 0) {
        try {
          tp = await this.prisma.ticketedBuyerProfile.update({
            where: { userId: user.id },
            data: updates,
          });
        } catch (err) {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
            throw new ConflictException(
              'This email or phone number is already registered for ticketing under another account.',
            );
          }
          throw err;
        }
      }
    }

    return { user, tp };
  }

  async bootstrapTicketedBuyer(tokenUser: TokenUser, fullName?: string) {
    const { user, tp } = await this.ensureTicketedUserAndProfile(tokenUser, fullName);
    return {
      userId: user.id,
      verifiedEmail: tp.verifiedEmail,
      verifiedPhone: tp.verifiedPhone,
      emailVerified: Boolean(tp.verifiedEmail),
      phoneVerified: Boolean(tp.verifiedPhone),
      fullName: tp.fullName,
      // Pre-fill convenience only for pre-existing buyers who entered an unverified phone earlier
      savedPhoneHint: !tp.verifiedPhone ? user.phone ?? null : null,
    };
  }

  async verifyTicketedPhone(
    tokenUser: TokenUser,
    phoneProofToken: string,
    fullName?: string,
  ): Promise<{ verifiedPhone: string; phoneVerified: boolean; fullName: string | null }> {
    let decodedProof: firebaseAdmin.auth.DecodedIdToken;
    try {
      decodedProof = await firebaseAdmin.auth().verifyIdToken(phoneProofToken);
    } catch {
      throw new UnauthorizedException('Phone verification proof expired. Please verify OTP again.');
    }

    const verifiedPhone = this.normalizeE164Phone(decodedProof.phone_number);
    if (!verifiedPhone) {
      throw new BadRequestException('Verified phone number missing from Firebase proof.');
    }

    const { user, tp } = await this.ensureTicketedUserAndProfile(tokenUser, fullName);
    if (tp.verifiedPhone) {
      if (tp.verifiedPhone === verifiedPhone) {
        return { verifiedPhone, phoneVerified: true, fullName: tp.fullName };
      }
      throw new BadRequestException('Your verified phone number is already locked for ticketing.');
    }

    const conflict = await this.prisma.ticketedBuyerProfile.findFirst({
      where: { verifiedPhone, NOT: { userId: user.id } },
      select: { verifiedEmail: true },
    });
    if (conflict) {
      const hint = conflict.verifiedEmail ? ` under ${this.maskEmail(conflict.verifiedEmail)}` : '';
      throw new ConflictException(
        `This phone number is already registered for ticketing${hint}. Please sign in with that account instead.`,
      );
    }

    const trimmedName = fullName?.trim();
    try {
      const updated = await this.prisma.ticketedBuyerProfile.update({
        where: { userId: user.id },
        data: {
          verifiedPhone,
          phoneVerifiedAt: new Date(),
          ...(trimmedName && !tp.fullName ? { fullName: trimmedName.slice(0, 100) } : {}),
        },
      });
      return {
        verifiedPhone: updated.verifiedPhone!,
        phoneVerified: true,
        fullName: updated.fullName,
      };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException(
          'This phone number is already registered for ticketing under another account.',
        );
      }
      throw err;
    }
  }

  async sendTicketedEmailOtp(
    tokenUser: TokenUser,
    rawEmail: string,
  ): Promise<{ message: string; expiresInSeconds: number; cooldownSeconds: number }> {
    if (!this.redis || !this.mailService) {
      throw new ServiceUnavailableException('Email verification service is temporarily unavailable');
    }

    const { user, tp } = await this.ensureTicketedUserAndProfile(tokenUser);
    if (tp.verifiedEmail) {
      throw new BadRequestException('Your email address is already verified and locked for ticketing.');
    }

    const normalizedEmail = rawEmail.trim().toLowerCase();
    const conflict = await this.prisma.ticketedBuyerProfile.findFirst({
      where: { verifiedEmail: normalizedEmail, NOT: { userId: user.id } },
      select: { verifiedPhone: true },
    });
    if (conflict) {
      const phoneHint = conflict.verifiedPhone ? ` (${this.maskPhone(conflict.verifiedPhone)})` : '';
      throw new ConflictException(
        `This email is already registered for ticketing${phoneHint}. Please sign in with Google or that phone number instead.`,
      );
    }

    const cooldownKey = `ticketed_email_otp:cooldown:${user.id}:${normalizedEmail}`;
    const onCooldown = await this.redis.exists(cooldownKey);
    if (onCooldown) {
      throw new HttpException(
        'Please wait a few seconds before requesting another verification code.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    const otpKey = `ticketed_email_otp:code:${user.id}:${normalizedEmail}`;

    await this.redis.set(otpKey, { hash: this.hashOtp(otp), attempts: 0 }, 600);
    await this.redis.set(cooldownKey, '1', 45);
    await this.mailService.sendEmailVerificationOtp(normalizedEmail, otp);

    return {
      message: 'Verification code sent to your email.',
      expiresInSeconds: 600,
      cooldownSeconds: 45,
    };
  }

  async verifyTicketedEmailOtp(
    tokenUser: TokenUser,
    rawEmail: string,
    otp: string,
    fullName?: string,
  ): Promise<{ verifiedEmail: string; emailVerified: boolean; fullName: string | null }> {
    if (!this.redis) {
      throw new ServiceUnavailableException('Email verification service is temporarily unavailable');
    }

    const { user, tp } = await this.ensureTicketedUserAndProfile(tokenUser, fullName);
    if (tp.verifiedEmail) {
      throw new BadRequestException('Your email address is already verified and locked for ticketing.');
    }

    const normalizedEmail = rawEmail.trim().toLowerCase();
    const otpKey = `ticketed_email_otp:code:${user.id}:${normalizedEmail}`;
    const cooldownKey = `ticketed_email_otp:cooldown:${user.id}:${normalizedEmail}`;
    const record = await this.redis.get<{ hash: string; attempts: number }>(otpKey);

    if (!record || typeof record.hash !== 'string') {
      throw new BadRequestException('Verification code expired or not found. Please request a new code.');
    }
    if ((record.attempts ?? 0) >= 5) {
      await this.redis.del(otpKey);
      throw new HttpException(
        'Too many incorrect attempts. Please request a new verification code.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const expectedBuf = Buffer.from(record.hash, 'hex');
    const providedBuf = Buffer.from(this.hashOtp(otp), 'hex');
    const isMatch =
      providedBuf.length === expectedBuf.length && crypto.timingSafeEqual(providedBuf, expectedBuf);

    if (!isMatch) {
      const nextAttempts = (record.attempts ?? 0) + 1;
      if (nextAttempts >= 5) {
        await this.redis.del(otpKey);
        throw new HttpException(
          'Too many incorrect attempts. Please request a new verification code.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      await this.redis.set(otpKey, { hash: record.hash, attempts: nextAttempts }, 600);
      throw new BadRequestException('Incorrect verification code. Please check and try again.');
    }

    const conflict = await this.prisma.ticketedBuyerProfile.findFirst({
      where: { verifiedEmail: normalizedEmail, NOT: { userId: user.id } },
      select: { verifiedPhone: true },
    });
    if (conflict) {
      const phoneHint = conflict.verifiedPhone ? ` (${this.maskPhone(conflict.verifiedPhone)})` : '';
      throw new ConflictException(
        `This email is already registered for ticketing${phoneHint}. Please sign in with that account instead.`,
      );
    }

    const trimmedName = fullName?.trim();
    try {
      const updated = await this.prisma.ticketedBuyerProfile.update({
        where: { userId: user.id },
        data: {
          verifiedEmail: normalizedEmail,
          emailVerifiedAt: new Date(),
          ...(trimmedName && !tp.fullName ? { fullName: trimmedName.slice(0, 100) } : {}),
        },
      });
      await Promise.all([this.redis.del(otpKey), this.redis.del(cooldownKey)]);
      return {
        verifiedEmail: updated.verifiedEmail!,
        emailVerified: true,
        fullName: updated.fullName,
      };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException(
          'This email is already registered for ticketing under another account.',
        );
      }
      throw err;
    }
  }

  async checkPhoneExists(phone: string): Promise<{ exists: boolean }> {
    const user = await this.prisma.user.findFirst({
      where: { phone },
      select: { id: true },
    });
    return { exists: user !== null };
  }
}

interface ResolvedIdentity {
  email?: string;
  phone?: string;
  firstName: string;
  lastName: string;
  avatarUrl?: string;
  gender?: Gender;
}
