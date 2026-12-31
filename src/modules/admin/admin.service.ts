import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';
import { ConfigService } from '@nestjs/config';
import { EventKind, EventStatus, MediaType, OrderStatus, Prisma, SponsorshipStatus, Visibility } from '@prisma/client';
import * as crypto from 'crypto';
import * as firebaseAdmin from 'firebase-admin';
import { PrismaService } from '../../prisma/prisma.service';
import { computeDealPaymentBreakdown, computeOfflineDealPaymentBreakdown, DEFAULT_SPONSORSHIP_GST_RATE } from '../../common/utils/sponsorship-deal-payment.util';
import { ListHostsQueryDto } from './dto/list-hosts-query.dto';
import { ListAdminsQueryDto } from './dto/list-admins-query.dto';
import { ListRolesQueryDto } from './dto/list-roles-query.dto';
import { RejectHostDto } from './dto/reject-host.dto';
import { SuspendHostDto } from './dto/suspend-host.dto';
import { RejectEventDto } from './dto/reject-event.dto';
import { ForceCancelEventDto } from './dto/force-cancel-event.dto';
import { InviteAdminDto } from './dto/invite-admin.dto';
import { CreateCouponDto } from './dto/create-coupon.dto';
import { UpdateCouponDto } from './dto/update-coupon.dto';
import { ListCouponsQueryDto } from './dto/list-coupons-query.dto';
import { CreateCategoryDto } from './dto/create-category.dto';
import { UpdateCategoryDto } from './dto/update-category.dto';
import { CreateInterestDto } from './dto/create-interest.dto';
import { UpdateInterestDto } from './dto/update-interest.dto';
import { ListEventsQueryDto } from './dto/list-events-query.dto';
import { CreateAdminEventDto, UpdateAdminEventDto } from './dto/create-admin-event.dto';
import {
  AddEventEligibilityDto,
  CreatePartnerPassDto,
  SetCouponCommunitiesDto,
  UpdateEventEligibilityDto,
} from './dto/community-eligibility.dto';
import { ListTicketedEventOrdersQueryDto } from './dto/ticketed-event-reports.dto';
import { ListSponsorshipsQueryDto } from './dto/list-sponsorships-query.dto';
import { ListCampaignsQueryDto } from './dto/list-campaigns-query.dto';
import { UpdateAdminCampaignDto } from './dto/update-admin-campaign.dto';
import { ListCommunityProfilesQueryDto } from './dto/list-community-profiles-query.dto';
import { MarkSponsorshipDealPaidOfflineDto } from './dto/mark-sponsorship-deal-paid-offline.dto';
import { ListBrandsQueryDto, BrandProfileStatus } from './dto/list-brands-query.dto';
import { CreateAdminSponsorshipDto } from './dto/create-admin-sponsorship.dto';
import { UpdateAdminSponsorshipDto } from './dto/update-admin-sponsorship.dto';
import { ListEligibleHostsQueryDto } from './dto/list-eligible-hosts-query.dto';
import { CreateAdminCommunityProfileDto } from './dto/create-admin-community-profile.dto';
import { UpdateAdminCommunityProfileDto } from './dto/update-admin-community-profile.dto';
import { ListSpaceCommunityProfilesQueryDto } from './dto/list-space-community-profiles-query.dto';
import { ListEligibleSpacePartnersQueryDto } from './dto/list-eligible-space-partners-query.dto';
import { ListSpacePartnersQueryDto } from './dto/list-space-partners-query.dto';
import { CreateAdminSpaceCommunityProfileDto } from './dto/create-admin-space-community-profile.dto';
import { UpdateAdminSpaceCommunityProfileDto } from './dto/update-admin-space-community-profile.dto';
import { ListOrdersQueryDto } from './dto/list-orders-query.dto';
import { UpdateGstRateDto } from './dto/update-gst-rate.dto';
import { UpdatePlanFeeRateDto } from './dto/update-plan-fee-rate.dto';
import { CreateHostFeePromoDto } from './dto/create-host-fee-promo.dto';
import { UpdateHostFeePromoDto } from './dto/update-host-fee-promo.dto';
import { UpdateAdminProfileDto } from './dto/update-admin-profile.dto';
import { SendAnnouncementDto } from './dto/send-announcement.dto';
import { ListAnnouncementsQueryDto } from './dto/list-announcements-query.dto';
import { ListSponsorshipChatsQueryDto } from '../sponsorship/dto/list-sponsorship-chats-query.dto';
import { SendChatMessageDto } from '../sponsorship/dto/send-chat-message.dto';
import { UpdateChatMessageDto } from '../sponsorship/dto/update-chat-message.dto';
import { ListSpaceChatsQueryDto } from '../spaces/dto/list-space-chats-query.dto';
import { SendSpaceChatMessageDto } from '../spaces/dto/send-space-chat-message.dto';
import { ListSpaceHostChatsQueryDto } from '../space-host-interest/dto/list-space-host-chats-query.dto';
import { SendSpaceHostChatMessageDto } from '../space-host-interest/dto/send-space-host-chat-message.dto';
import { CreateCollaborationMessageDto } from '../community-collaboration/dto/create-collaboration-message.dto';
import { SponsorshipInvoicePdfService } from '../sponsorship/sponsorship-invoice-pdf.service';
import { SponsorshipReportPdfService } from '../sponsorship/sponsorship-report-pdf.service';
import { RESOLVED_SYSTEM_MESSAGE } from '../meetday-chat/meetday-chat.service';
import { StorageService } from '../../common/storage/storage.service';
import { CryptoService } from '../../common/crypto/crypto.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationsGateway } from '../notifications/notifications.gateway';
import { RedisService } from '../../common/redis/redis.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { InterestsService } from '../interests/interests.service';
import { RefundsService } from '../refunds/refunds.service';
import {
  applyEventChanges,
  classifyVenueChange,
  EventChanges,
  VenueMateriality,
} from '../events/event-changes.util';
import { APPROVED_EVENT_STATUSES, getEventEndAt, parseTimeOfDay } from '../events/event-time.util';

const COMMUNITY_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const COMMUNITY_CODE_LENGTH = 8;

export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '""';
  let str = String(value);
  if (typeof value === 'string' && /^[\s\u0009\u000D]*[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

const DEFAULT_RESERVED_EVENT_SLUGS = new Set([
  // Top-level routes in meetday-frontend/src/app
  'api',
  'attendee',
  'brand',
  'communities',
  'community',
  'events',
  'experiences',
  'explore',
  'forbidden',
  'orders',
  'space',
  'spaces',
  // Platform / auth / system paths
  'admin',
  'login',
  'signup',
  'logout',
  'register',
  'auth',
  'oauth',
  'callback',
  'verify',
  'profile',
  'settings',
  'dashboard',
  'onboarding',
  'support',
  'help',
  'about',
  'terms',
  'privacy',
  'pricing',
  'contact',
  'search',
  'scan',
  'tickets',
  'ticketed',
  'checkout',
  'payments',
  'health',
  'static',
  'assets',
  'public',
  'app',
  'www',
]);
import { TeamAccessService } from '../../common/team-access/team-access.service';

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    @InjectQueue('mail') private readonly mailQueue: Queue,
    private readonly storageService: StorageService,
    private readonly notificationsService: NotificationsService,
    private readonly notificationsGateway: NotificationsGateway,
    private readonly redis: RedisService,
    private readonly auditLogService: AuditLogService,
    private readonly interestsService: InterestsService,
    private readonly refundsService: RefundsService,
    private readonly sponsorshipInvoicePdfService: SponsorshipInvoicePdfService,
    private readonly sponsorshipReportPdfService: SponsorshipReportPdfService,
    private readonly teamAccessService: TeamAccessService,
    private readonly cryptoService: CryptoService,
  ) { }

  async listAdmins(query: ListAdminsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    // Include-list, not exclude-list — an exclude-list (e.g. just USER/HOST) silently
    // lets any other non-admin role (BRAND, etc.) leak into this list as new roles are added.
    const ADMIN_ROLES = ['SUPER_ADMIN', 'CITY_ADMIN', 'MODERATOR', 'SUPPORT'];

    // A user can hold (or be pending for) admin access three ways: their PRIMARY role is an
    // admin role (fresh invite), they're primarily a HOST/BRAND/USER with a SECONDARY
    // `adminRoleId` granted, or that secondary grant is still `pendingAdminRoleId` (invited but
    // hasn't clicked the link yet). Missing the secondary cases here made those grants invisible
    // in this list, which is also why re-inviting the same email later surfaced as a confusing
    // 409 with no way to see/undo the existing grant.
    const where: any = query.role
      ? { OR: [{ role: { name: query.role } }, { adminRole: { name: query.role } }, { pendingAdminRole: { name: query.role } }] }
      : {
        OR: [
          { role: { name: { in: ADMIN_ROLES } } },
          { adminRoleId: { not: null } },
          { pendingAdminRoleId: { not: null } },
        ],
      };

    if (query.isActive !== undefined) where.isActive = query.isActive;

    const [admins, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          isActive: true,
          mustCompleteProfile: true,
          createdAt: true,
          adminInviteRequestedAt: true,
          role: { select: { name: true } },
          adminRole: { select: { name: true } },
          pendingAdminRole: { select: { name: true } },
          adminProfile: { select: { managedCities: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.user.count({ where }),
    ]);

    // "Online" means they currently have the admin panel open (a live socket connected to
    // the shared /notifications gateway) — not to be confused with `isActive` (account enabled).
    const onlineIds = await this.notificationsGateway.getOnlineUserIds(admins.map((a) => a.id));
    const adminsWithPresence = admins.map((a) => ({ ...a, isOnline: onlineIds.has(a.id) }));

    return { admins: adminsWithPresence, total, page, limit };
  }

  async getRoles(query: ListRolesQueryDto) {
    const END_USER_ROLES = ['USER', 'HOST'];

    return this.prisma.role.findMany({
      where: query.adminOnly ? { name: { notIn: END_USER_ROLES } } : undefined,
      select: { id: true, name: true, description: true },
      orderBy: { name: 'asc' },
    });
  }

  async inviteAdmin(dto: InviteAdminDto) {
    // Look up the role
    const role = await this.prisma.role.findUnique({ where: { id: dto.roleId } });
    if (!role) {
      throw new BadRequestException('Invalid roleId');
    }
    // managedCities is optional even for CITY_ADMIN — an empty/omitted list means "all cities"
    // (same convention already used by the Admins list "Scope" column), not an error.

    const adminUrl = this.configService.get<string>('adminUrl');

    // An email that already has a User row (e.g. registered as HOST/BRAND) still goes through
    // the SAME invite → email → confirm flow as a brand-new invite — access is only granted
    // (adminRoleId) once they click the emailed reset-password link, via a `pendingAdminRoleId`
    // holding state, never an instant silent grant.
    const existingInDb = await this.prisma.user.findFirst({
      where: { email: dto.email },
      select: { id: true, adminRoleId: true, pendingAdminRoleId: true },
    });
    if (existingInDb) {
      if (existingInDb.adminRoleId) {
        throw new ConflictException(`A user with email ${dto.email} already has admin access`);
      }
      if (existingInDb.pendingAdminRoleId) {
        throw new ConflictException(`A user with email ${dto.email} already has a pending admin invite`);
      }

      const resetLink = await firebaseAdmin.auth().generatePasswordResetLink(dto.email, {
        url: `${adminUrl}/login`,
      });

      await this.prisma.user.update({
        where: { id: existingInDb.id },
        data: { pendingAdminRoleId: role.id, adminInviteRequestedAt: new Date() },
      });

      void this.mailQueue
        .add('admin-invite', { to: dto.email, roleName: role.name, resetLink })
        .catch((err) => this.logger.error('Failed to queue admin-invite mail', err));

      return { message: 'Invitation sent' };
    }

    // Check Firebase for existing user
    try {
      await firebaseAdmin.auth().getUserByEmail(dto.email);
      throw new ConflictException(`A Firebase user with email ${dto.email} already exists`);
    } catch (error: any) {
      if (error?.errorInfo?.code !== 'auth/user-not-found') {
        throw error;
      }
      // auth/user-not-found — safe to proceed
    }

    // Generate a temp password that meets Firebase complexity requirements — never sent to invitee
    const tempPassword = crypto.randomBytes(16).toString('hex') + '!A1';

    // Create Firebase user
    const firebaseUser = await firebaseAdmin.auth().createUser({
      email: dto.email,
      password: tempPassword,
    });

    // Generate password reset link. Firebase's Admin SDK always routes generatePasswordResetLink
    // through ITS OWN hosted reset-password UI first for web (consuming the one-time oobCode
    // there) before following `url` as a plain "Continue" link with no live code left — so a
    // custom page trying to independently verify/consume that same code can never work. Point
    // `url` at /login instead: the login page itself calls POST /auth/activate on every sign-in
    // attempt, which is what actually confirms a fresh invite or a pending admin grant.
    const resetLink = await firebaseAdmin.auth().generatePasswordResetLink(dto.email, {
      url: `${adminUrl}/login`,
    });

    // Create DB user — inactive until they complete profile
    await this.prisma.user.create({
      data: {
        firebaseUid: firebaseUser.uid,
        email: dto.email,
        firstName: dto.firstName,
        lastName: dto.lastName,
        isActive: false,
        mustCompleteProfile: true,
        adminInviteRequestedAt: new Date(),
        role: { connect: { id: role.id } },
      },
    });

    void this.mailQueue.add('admin-invite', {
      to: dto.email,
      roleName: role.name,
      resetLink,
    }).catch((err) => this.logger.error('Failed to queue admin-invite mail', err));

    return { message: 'Invitation sent' };
  }

  private readonly ownProfileSelect = {
    id: true,
    email: true,
    phone: true,
    firstName: true,
    lastName: true,
    avatarUrl: true,
    isActive: true,
    role: { select: { name: true } },
    createdAt: true,
    updatedAt: true,
  } as const;

  private async presignAvatar<T extends { avatarUrl: string | null }>(admin: T): Promise<T> {
    return {
      ...admin,
      avatarUrl: admin.avatarUrl
        ? await this.storageService.getPresignedDownloadUrl(admin.avatarUrl)
        : null,
    };
  }

  async getOwnProfile(userId: string) {
    const admin = await this.prisma.user.findUnique({
      where: { id: userId },
      select: this.ownProfileSelect,
    });

    if (!admin) {
      throw new NotFoundException('Admin not found');
    }

    return this.presignAvatar(admin);
  }

  async updateOwnProfile(userId: string, dto: UpdateAdminProfileDto) {
    const data: Prisma.UserUpdateInput = {};
    if (dto.avatarKey !== undefined) data.avatarUrl = dto.avatarKey;
    if (dto.phone !== undefined) data.phone = dto.phone;
    if (dto.firstName !== undefined) data.firstName = dto.firstName;
    if (dto.lastName !== undefined) data.lastName = dto.lastName;

    try {
      const admin = await this.prisma.user.update({
        where: { id: userId },
        data,
        select: this.ownProfileSelect,
      });
      return this.presignAvatar(admin);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError) {
        if (err.code === 'P2002') {
          throw new ConflictException('Phone number already in use');
        }
        if (err.code === 'P2025') {
          throw new NotFoundException('Admin not found');
        }
      }
      throw err;
    }
  }

  async listPendingHosts(query: ListHostsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where = { kycStatus: 'VERIFIED' as const, approvalStatus: 'PENDING' as const };

    const [hosts, total] = await Promise.all([
      this.prisma.hostProfile.findMany({
        where,
        include: {
          user: { select: { id: true, email: true, firstName: true, lastName: true, phone: true } },
          categories: { include: { category: true } },
        },
        orderBy: { createdAt: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.hostProfile.count({ where }),
    ]);

    return { hosts, total, page, limit };
  }

  async listAllHosts(query: ListHostsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where: any = {};
    if (query.approvalStatus) where.approvalStatus = query.approvalStatus;
    if (query.kycStatus) where.kycStatus = query.kycStatus;
    if (query.plan) where.currentPlan = query.plan;
    if (query.city) where.city = { contains: query.city, mode: 'insensitive' };
    if (query.search) {
      where.OR = [
        { displayName: { contains: query.search, mode: 'insensitive' } },
        { communityName: { contains: query.search, mode: 'insensitive' } },
        { communityProfile: { name: { contains: query.search, mode: 'insensitive' } } },
        { user: { email: { contains: query.search, mode: 'insensitive' } } },
        { user: { firstName: { contains: query.search, mode: 'insensitive' } } },
        { user: { lastName: { contains: query.search, mode: 'insensitive' } } },
      ];
    }

    const [hosts, total] = await Promise.all([
      this.prisma.hostProfile.findMany({
        where,
        include: {
          user: { select: { id: true, email: true, firstName: true, lastName: true, phone: true } },
          categories: { include: { category: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.hostProfile.count({ where }),
    ]);

    return { hosts, total, page, limit };
  }

  async getHostDetail(hostProfileId: string) {
    const host = await this.prisma.hostProfile.findUnique({
      where: { id: hostProfileId },
      include: {
        user: true,
        categories: { include: { category: true } },
        subscriptions: { orderBy: { createdAt: 'desc' }, take: 5 },
        payoutAccount: true,
      },
    });

    if (!host) throw new NotFoundException('Host not found');
    return host;
  }

  async approveHost(hostProfileId: string, adminId: string) {
    const host = await this.prisma.hostProfile.findUnique({
      where: { id: hostProfileId },
      include: { user: { select: { id: true, email: true, firstName: true } } },
    });

    if (!host) throw new NotFoundException('Host not found');
    if (host.kycStatus !== 'VERIFIED') {
      throw new BadRequestException('Host KYC must be verified before approval');
    }
    if (host.approvalStatus !== 'PENDING') {
      throw new BadRequestException('Host is not in a pending approval state');
    }

    await this.prisma.hostProfile.update({
      where: { id: hostProfileId },
      data: {
        approvalStatus: 'APPROVED',
        approvedAt: new Date(),
        approvedBy: adminId,
        currentPlan: 'DISCOVER',
      },
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'KYC_APPROVED',
      entityType: 'HOST',
      entityId: hostProfileId,
    });

    void this.mailQueue.add('host-approved', {
      to: host.user.email,
      hostName: host.user.firstName,
    }).catch((err) => this.logger.error('Failed to queue host-approved mail', err));
    void this.notificationsService.create(
      host.user.id,
      'host_approved',
      'Application Approved',
      "Your host application has been approved. You're now on the DISCOVER plan.",
    ).catch((err) => this.logger.error('Failed to create host_approved notification', err));

    return { message: 'Host approved successfully' };
  }

  async deactivateAdmin(targetAdminId: string, requestingAdminId: string) {
    if (targetAdminId === requestingAdminId) {
      throw new BadRequestException('You cannot deactivate your own account');
    }

    const ADMIN_ROLES = ['SUPER_ADMIN', 'CITY_ADMIN', 'MODERATOR', 'SUPPORT'];

    const target = await this.prisma.user.findUnique({
      where: { id: targetAdminId },
      select: {
        id: true,
        firebaseUid: true,
        isActive: true,
        adminRoleId: true,
        pendingAdminRoleId: true,
        role: { select: { name: true } },
      },
    });

    if (!target) throw new NotFoundException('Admin user not found');

    const primaryIsAdmin = ADMIN_ROLES.includes(target.role.name);
    if (!primaryIsAdmin && !target.adminRoleId && !target.pendingAdminRoleId) {
      throw new BadRequestException('Target user is not an admin account');
    }

    if (target.role.name === 'SUPER_ADMIN') {
      throw new ForbiddenException('A SUPER_ADMIN account cannot be deactivated via this endpoint');
    }

    // A SECONDARY admin grant (HOST/BRAND/USER primarily, admin access layered on via
    // adminRoleId/pendingAdminRoleId — see inviteAdmin()) has no separate active/inactive flag
    // to flip; "deactivate" here means fully revoking the grant (or cancelling the not-yet-
    // confirmed invite) so the email becomes invitable again, while leaving their primary
    // account (and Firebase login) completely untouched.
    if (!primaryIsAdmin) {
      await this.prisma.user.update({
        where: { id: targetAdminId },
        data: { adminRoleId: null, pendingAdminRoleId: null },
      });
      return { message: 'Admin access revoked — their primary account is unaffected' };
    }

    if (!target.isActive) {
      throw new BadRequestException('Admin account is already inactive');
    }

    await Promise.all([
      this.prisma.user.update({
        where: { id: targetAdminId },
        data: { isActive: false },
      }),
      firebaseAdmin.auth().updateUser(target.firebaseUid, { disabled: true }),
    ]);

    return { message: 'Admin account deactivated successfully' };
  }

  async reactivateAdmin(targetAdminId: string, requestingAdminId: string) {
    if (targetAdminId === requestingAdminId) {
      throw new BadRequestException('You cannot reactivate your own account via this endpoint');
    }

    const END_USER_ROLES = ['USER', 'HOST'];

    const target = await this.prisma.user.findUnique({
      where: { id: targetAdminId },
      select: { id: true, firebaseUid: true, isActive: true, role: { select: { name: true } } },
    });

    if (!target) throw new NotFoundException('Admin user not found');

    if (END_USER_ROLES.includes(target.role.name)) {
      throw new BadRequestException('Target user is not an admin account');
    }

    if (target.isActive) {
      throw new BadRequestException('Admin account is already active');
    }

    await Promise.all([
      this.prisma.user.update({
        where: { id: targetAdminId },
        data: { isActive: true },
      }),
      firebaseAdmin.auth().updateUser(target.firebaseUid, { disabled: false }),
    ]);

    return { message: 'Admin account reactivated successfully' };
  }

  async deleteAdmin(targetAdminId: string, requestingAdminId: string) {
    if (targetAdminId === requestingAdminId) {
      throw new BadRequestException('You cannot delete your own account');
    }

    const ADMIN_ROLES = ['SUPER_ADMIN', 'CITY_ADMIN', 'MODERATOR', 'SUPPORT'];

    const target = await this.prisma.user.findUnique({
      where: { id: targetAdminId, deletedAt: null },
      select: {
        id: true,
        firebaseUid: true,
        adminRoleId: true,
        pendingAdminRoleId: true,
        role: { select: { name: true } },
      },
    });

    if (!target) throw new NotFoundException('Admin user not found');

    const primaryIsAdmin = ADMIN_ROLES.includes(target.role.name);
    if (!primaryIsAdmin && !target.adminRoleId && !target.pendingAdminRoleId) {
      throw new BadRequestException('Target user is not an admin account');
    }

    // Unlike deactivateAdmin, deleting a SUPER_ADMIN account is permitted here —
    // this endpoint is intentionally restricted to SUPER_ADMIN callers only.
    if (!primaryIsAdmin) {
      // Secondary admin grant only — revoke the grant, leave the primary account untouched.
      await this.prisma.user.update({
        where: { id: targetAdminId },
        data: { adminRoleId: null, pendingAdminRoleId: null },
      });
      return { message: 'Admin access revoked — their primary account is unaffected' };
    }

    await this.prisma.user.update({
      where: { id: targetAdminId },
      data: { deletedAt: new Date(), isActive: false },
    });

    await firebaseAdmin
      .auth()
      .updateUser(target.firebaseUid, { disabled: true })
      .catch((err) => this.logger.error('Failed to disable Firebase account during admin delete', err));

    return { message: 'Admin account deleted successfully' };
  }

  async createCoupon(dto: CreateCouponDto, creatingAdminId: string) {
    const existing = await this.prisma.coupon.findUnique({ where: { code: dto.code } });
    if (existing) {
      throw new ConflictException(`Coupon code "${dto.code}" is already taken`);
    }

    if (dto.validFrom && dto.validUntil && new Date(dto.validFrom) >= new Date(dto.validUntil)) {
      throw new BadRequestException('validFrom must be before validUntil');
    }

    if (dto.forTicketedEvent && !dto.eventId) {
      throw new BadRequestException('eventId is required for ticketed event coupons');
    }

    let linkedEvent: { id: string; kind: EventKind; tickets: Array<{ price: Prisma.Decimal }> } | null = null;
    if (dto.eventId) {
      linkedEvent = await this.prisma.event.findUnique({
        where: { id: dto.eventId },
        select: {
          id: true,
          kind: true,
          tickets: { select: { price: true } },
        },
      });
      if (!linkedEvent) {
        throw new NotFoundException('Event not found');
      }
      if (dto.forTicketedEvent && linkedEvent.kind !== EventKind.TICKETED_ONLY) {
        throw new BadRequestException('Selected event must be a Ticketed Event');
      }

      this.validateEventCouponDiscount(dto.discountType, dto.discountValue, linkedEvent);
    }

    const coupon = await this.prisma.coupon.create({
      data: {
        code: dto.code,
        description: dto.description,
        target: dto.target,
        discountType: dto.discountType,
        discountValue: dto.discountValue,
        maxUsages: dto.maxUsages,
        maxUsagesPerUser: dto.maxUsagesPerUser,
        minOrderValue: dto.minOrderValue ?? null,
        maxDiscountAmount: dto.maxDiscountAmount ?? null,
        isActive: true,
        validFrom: dto.validFrom ? new Date(dto.validFrom) : undefined,
        validUntil: dto.validUntil ? new Date(dto.validUntil) : undefined,
        eventId: dto.eventId ?? null,
        createdBy: creatingAdminId,
      },
      include: {
        event: { select: { id: true, title: true, kind: true } },
      },
    });

    // Notify users who saved this event when an event-scoped attendee offer is created (host events only)
    if (dto.target === 'ATTENDEE' && dto.eventId && linkedEvent?.kind === EventKind.HOST_EVENT) {
      void this.notifySavedEventUsers(dto.eventId, coupon.code, dto.description);
    }

    return coupon;
  }

  private validateEventCouponDiscount(
    discountType: string,
    discountValue: number,
    event: { kind: EventKind; tickets: Array<{ price: Prisma.Decimal }> },
  ) {
    if (discountType === 'PERCENTAGE') {
      if (event.kind === EventKind.TICKETED_ONLY && (discountValue < 1 || discountValue > 100)) {
        throw new BadRequestException('Percentage discount must be between 1 and 100');
      }
      if (discountValue <= 0 || discountValue > 100) {
        throw new BadRequestException('Percentage discount must not exceed 100');
      }
      return;
    }

    if (discountValue <= 0) {
      throw new BadRequestException('Flat discount must be greater than 0');
    }

    if (event.tickets.length > 0) {
      const paidPrices = event.tickets.map((t) => Number(t.price)).filter((p) => p > 0);
      if (paidPrices.length === 0) {
        throw new BadRequestException(
          'Flat discount cannot be applied when all ticket tiers on this event are free (₹0)',
        );
      }
      const minTierPrice = Math.min(...paidPrices);
      if (discountValue > minTierPrice) {
        throw new BadRequestException(
          `Flat discount (₹${discountValue}) cannot exceed the cheapest paid ticket tier price (₹${minTierPrice})`,
        );
      }
    }
  }

  private async notifySavedEventUsers(eventId: string, code: string, description?: string) {
    try {
      const event = await this.prisma.event.findUnique({
        where: { id: eventId },
        select: { title: true },
      });
      if (!event) return;

      const saved = await this.prisma.savedEvent.findMany({
        where: { eventId },
        select: { userId: true },
      });
      if (!saved.length) return;

      const body = description ?? `Use code ${code} to save on your ticket.`;

      await Promise.all(
        saved.map((s) =>
          this.notificationsService
            .create(s.userId, 'event_promo', `New offer for "${event.title}"`, body, { eventId, code })
            .catch((err) => this.logger.error(`Failed to notify user ${s.userId} of promo`, err)),
        ),
      );
    } catch (err) {
      this.logger.error('notifySavedEventUsers failed', err);
    }
  }

  async listCoupons(query: ListCouponsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where: any = {};
    if (query.target !== undefined) where.target = query.target;
    if (query.isActive !== undefined) where.isActive = query.isActive;
    if (query.eventId !== undefined) where.eventId = query.eventId;

    const [coupons, total] = await Promise.all([
      this.prisma.coupon.findMany({
        where,
        include: {
          _count: { select: { redemptions: true, orderUsages: true, communityEligibilities: true } },
          createdByUser: { select: { id: true, firstName: true, lastName: true, email: true } },
          event: { select: { id: true, title: true, kind: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.coupon.count({ where }),
    ]);

    return { coupons, total, page, limit };
  }

  async getCouponDetail(couponId: string) {
    const coupon = await this.prisma.coupon.findUnique({
      where: { id: couponId },
      include: {
        _count: { select: { redemptions: true, orderUsages: true, communityEligibilities: true } },
        createdByUser: { select: { id: true, firstName: true, lastName: true, email: true } },
        event: { select: { id: true, title: true, kind: true } },
        communityEligibilities: {
          include: {
            hostProfile: {
              select: {
                id: true,
                displayName: true,
                communityName: true,
                user: { select: { id: true, firstName: true, lastName: true, email: true } },
              },
            },
          },
          orderBy: { createdAt: 'asc' },
        },
        redemptions: {
          orderBy: { createdAt: 'desc' },
          include: {
            user: { select: { id: true, firstName: true, lastName: true, email: true } },
          },
        },
        orderUsages: {
          orderBy: { createdAt: 'desc' },
          take: 50,
          select: {
            id: true,
            bookingId: true,
            status: true,
            subtotal: true,
            discountAmount: true,
            totalAmount: true,
            createdAt: true,
            user: { select: { id: true, firstName: true, lastName: true, email: true } },
            event: { select: { id: true, title: true } },
          },
        },
      },
    });

    if (!coupon) throw new NotFoundException('Coupon not found');
    return coupon;
  }

  async disableCoupon(couponId: string) {
    const coupon = await this.prisma.coupon.findUnique({ where: { id: couponId } });
    if (!coupon) throw new NotFoundException('Coupon not found');
    if (!coupon.isActive) throw new BadRequestException('Coupon is already inactive');

    await this.prisma.coupon.update({ where: { id: couponId }, data: { isActive: false } });
    return { message: 'Coupon disabled successfully' };
  }

  async enableCoupon(couponId: string) {
    const coupon = await this.prisma.coupon.findUnique({ where: { id: couponId } });
    if (!coupon) throw new NotFoundException('Coupon not found');
    if (coupon.isActive) throw new BadRequestException('Coupon is already active');

    await this.prisma.coupon.update({ where: { id: couponId }, data: { isActive: true } });
    return { message: 'Coupon enabled successfully' };
  }

  async updateCoupon(couponId: string, dto: UpdateCouponDto) {
    const coupon = await this.prisma.coupon.findUnique({
      where: { id: couponId },
      include: {
        _count: { select: { redemptions: true, orderUsages: true } },
        event: {
          select: {
            id: true,
            kind: true,
            tickets: { select: { price: true } },
          },
        },
      },
    });
    if (!coupon) throw new NotFoundException('Coupon not found');

    let nextCode: string | undefined;
    if (dto.code !== undefined) {
      const normalized = dto.code.trim().toUpperCase();
      if (normalized !== coupon.code) {
        if (
          coupon.usageCount > 0 ||
          (coupon._count?.redemptions ?? 0) > 0 ||
          (coupon._count?.orderUsages ?? 0) > 0
        ) {
          throw new BadRequestException('Cannot rename a coupon code that has already been redeemed');
        }
        const conflict = await this.prisma.coupon.findUnique({
          where: { code: normalized },
          select: { id: true },
        });
        if (conflict) {
          throw new ConflictException(`Coupon code "${normalized}" already exists`);
        }
        nextCode = normalized;
      }
    }

    const effValidFrom =
      dto.validFrom === null ? null : dto.validFrom ? new Date(dto.validFrom) : coupon.validFrom;
    const effValidUntil =
      dto.validUntil === null ? null : dto.validUntil ? new Date(dto.validUntil) : coupon.validUntil;
    if (effValidFrom && effValidUntil && effValidFrom >= effValidUntil) {
      throw new BadRequestException('validFrom must be before validUntil');
    }

    const effDiscountType = dto.discountType ?? coupon.discountType;
    const effDiscountValue = dto.discountValue ?? coupon.discountValue;
    if (coupon.event) {
      this.validateEventCouponDiscount(effDiscountType, effDiscountValue, coupon.event);
    } else if (effDiscountType === 'PERCENTAGE' && (effDiscountValue <= 0 || effDiscountValue > 100)) {
      throw new BadRequestException('Percentage discount must not exceed 100');
    }

    if (dto.maxUsages !== undefined && dto.maxUsages !== null && dto.maxUsages < coupon.usageCount) {
      throw new BadRequestException(
        `maxUsages cannot be set below the current usage count (${coupon.usageCount})`,
      );
    }

    return this.prisma.coupon.update({
      where: { id: couponId },
      data: {
        ...(nextCode ? { code: nextCode } : {}),
        ...(dto.description !== undefined ? { description: dto.description?.trim() || null } : {}),
        ...(dto.discountType !== undefined ? { discountType: dto.discountType } : {}),
        ...(dto.discountValue !== undefined ? { discountValue: dto.discountValue } : {}),
        ...(dto.maxUsages !== undefined ? { maxUsages: dto.maxUsages } : {}),
        ...(dto.maxUsagesPerUser !== undefined ? { maxUsagesPerUser: dto.maxUsagesPerUser } : {}),
        ...(dto.minOrderValue !== undefined ? { minOrderValue: dto.minOrderValue } : {}),
        ...(dto.maxDiscountAmount !== undefined ? { maxDiscountAmount: dto.maxDiscountAmount } : {}),
        ...(dto.validFrom !== undefined
          ? { validFrom: dto.validFrom ? new Date(dto.validFrom) : null }
          : {}),
        ...(dto.validUntil !== undefined
          ? { validUntil: dto.validUntil ? new Date(dto.validUntil) : null }
          : {}),
      },
      include: {
        event: { select: { id: true, title: true, kind: true } },
        _count: { select: { redemptions: true, orderUsages: true, communityEligibilities: true } },
      },
    });
  }

  async deleteCoupon(couponId: string) {
    const coupon = await this.prisma.coupon.findUnique({
      where: { id: couponId },
      include: {
        _count: { select: { redemptions: true, orderUsages: true } },
      },
    });
    if (!coupon) throw new NotFoundException('Coupon not found');

    if (
      coupon.usageCount > 0 ||
      coupon._count.redemptions > 0 ||
      coupon._count.orderUsages > 0
    ) {
      throw new BadRequestException(
        'Cannot delete a coupon that has already been used in orders or redemptions. Disable it instead.',
      );
    }

    await this.prisma.coupon.delete({ where: { id: couponId } });
    return { message: 'Coupon deleted successfully' };
  }

  async rejectHost(hostProfileId: string, _adminId: string, dto: RejectHostDto) {
    const host = await this.prisma.hostProfile.findUnique({
      where: { id: hostProfileId },
      include: { user: { select: { id: true, email: true, firstName: true } } },
    });

    if (!host) throw new NotFoundException('Host not found');
    if (host.approvalStatus !== 'PENDING') {
      throw new BadRequestException('Host is not in a pending approval state');
    }

    await this.prisma.hostProfile.update({
      where: { id: hostProfileId },
      data: { approvalStatus: 'REJECTED', rejectionReason: dto.rejectionReason },
    });

    this.auditLogService.log({
      actorId: _adminId,
      actorRole: 'ADMIN',
      action: 'KYC_REJECTED',
      entityType: 'HOST',
      entityId: hostProfileId,
      metadata: { reason: dto.rejectionReason },
    });

    void this.mailQueue.add('host-rejected', {
      to: host.user.email,
      hostName: host.user.firstName,
      reason: dto.rejectionReason,
    }).catch((err) => this.logger.error('Failed to queue host-rejected mail', err));
    void this.notificationsService.create(
      host.user.id,
      'host_rejected',
      'Application Not Approved',
      `Your host application was not approved. Reason: ${dto.rejectionReason}`,
    ).catch((err) => this.logger.error('Failed to create host_rejected notification', err));

    return { message: 'Host rejected successfully' };
  }

  async suspendHost(hostProfileId: string, adminId: string, dto: SuspendHostDto) {
    const host = await this.prisma.hostProfile.findUnique({
      where: { id: hostProfileId },
      include: { user: { select: { id: true, email: true, firstName: true } } },
    });

    if (!host) throw new NotFoundException('Host not found');
    if (host.approvalStatus !== 'APPROVED')
      throw new BadRequestException('Only approved hosts can be suspended');

    await this.prisma.hostProfile.update({
      where: { id: hostProfileId },
      data: { approvalStatus: 'SUSPENDED', rejectionReason: dto.reason },
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'ADMIN_HOST_SUSPENDED',
      entityType: 'HOST',
      entityId: hostProfileId,
      metadata: { reason: dto.reason },
    });

    void this.mailQueue
      .add('host-suspended', {
        to: host.user.email,
        hostName: host.user.firstName,
        reason: dto.reason,
      })
      .catch((err) => this.logger.error('Failed to queue host-suspended mail', err));
    void this.notificationsService
      .create(
        host.user.id,
        'host_suspended',
        'Account Suspended',
        'Your host account has been suspended. Please contact support for details.',
      )
      .catch((err) => this.logger.error('Failed to create host_suspended notification', err));

    return { message: 'Host suspended successfully' };
  }

  async restoreHost(hostProfileId: string, adminId: string) {
    const host = await this.prisma.hostProfile.findUnique({
      where: { id: hostProfileId },
      include: { user: { select: { id: true, email: true, firstName: true } } },
    });

    if (!host) throw new NotFoundException('Host not found');
    if (host.approvalStatus !== 'SUSPENDED')
      throw new BadRequestException('Host is not currently suspended');

    await this.prisma.hostProfile.update({
      where: { id: hostProfileId },
      data: { approvalStatus: 'APPROVED', rejectionReason: null },
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'ADMIN_HOST_RESTORED',
      entityType: 'HOST',
      entityId: hostProfileId,
    });

    void this.mailQueue
      .add('host-restored', {
        to: host.user.email,
        hostName: host.user.firstName,
      })
      .catch((err) => this.logger.error('Failed to queue host-restored mail', err));
    void this.notificationsService
      .create(
        host.user.id,
        'host_restored',
        'Account Restored',
        'Your host account has been restored. You can now create and manage events.',
      )
      .catch((err) => this.logger.error('Failed to create host_restored notification', err));

    return { message: 'Host restored successfully' };
  }

  // ── Category management ──────────────────────────────────────────────────

  async createCategory(dto: CreateCategoryDto) {
    const existing = await this.prisma.category.findUnique({ where: { name: dto.name } });
    if (existing) throw new ConflictException(`Category "${dto.name}" already exists`);

    const category = await this.prisma.category.create({
      data: { name: dto.name, description: dto.description },
      select: { id: true, name: true, description: true, isActive: true, createdAt: true },
    });

    await this.redis.del('categories:public');
    return category;
  }

  async updateCategory(id: string, dto: UpdateCategoryDto) {
    const category = await this.prisma.category.findUnique({ where: { id } });
    if (!category) throw new NotFoundException('Category not found');

    if (dto.name && dto.name !== category.name) {
      const conflict = await this.prisma.category.findUnique({ where: { name: dto.name } });
      if (conflict) throw new ConflictException(`Category "${dto.name}" already exists`);
    }

    const updated = await this.prisma.category.update({
      where: { id },
      data: {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.description !== undefined && { description: dto.description }),
        ...(dto.isActive !== undefined && { isActive: dto.isActive }),
      },
      select: { id: true, name: true, description: true, isActive: true, updatedAt: true },
    });

    await this.redis.del('categories:public');
    return updated;
  }

  async listCategoriesPublic() {
    const CACHE_KEY = 'categories:public';
    const cached = await this.redis.get<{ id: string; name: string; description: string | null }[]>(CACHE_KEY);
    if (cached) return cached;

    const categories = await this.prisma.category.findMany({
      where: { isActive: true } as any,
      select: { id: true, name: true, description: true },
      orderBy: { name: 'asc' },
    });
    await this.redis.set(CACHE_KEY, categories, 3600);
    return categories;
  }

  async listCategoriesAdmin(type?: 'EXPERIENCE' | 'SPACE') {
    return this.prisma.category.findMany({
      where: type ? { type } : undefined,
      select: { id: true, name: true, description: true, isActive: true, type: true, createdAt: true },
      orderBy: { name: 'asc' },
    });
  }

  // ── Event review ─────────────────────────────────────────────────────────

  async listPendingEvents(page: number, limit: number) {
    const where = { kind: EventKind.HOST_EVENT, status: 'UNDER_REVIEW' as const };

    const [events, total] = await Promise.all([
      this.prisma.event.findMany({
        where,
        select: {
          id: true,
          title: true,
          eventType: true,
          eventDate: true,
          city: true,
          isFree: true,
          updatedAt: true,
          category: { select: { id: true, name: true } },
          hostProfile: {
            select: {
              id: true,
              displayName: true,
              user: { select: { id: true, firstName: true, lastName: true, email: true } },
            },
          },
          _count: { select: { tickets: true } },
        },
        orderBy: { updatedAt: 'asc' }, // oldest submission first (FIFO)
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.event.count({ where }),
    ]);

    return { events, total, page, limit };
  }

  async approveEvent(eventId: string, adminId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: {
        hostProfile: {
          include: { user: { select: { id: true, email: true, firstName: true } } },
        },
      },
    });

    if (!event) throw new NotFoundException('Event not found');
    if (event.kind === EventKind.TICKETED_ONLY)
      throw new BadRequestException('Only host events can be approved through review');
    if (event.status !== 'UNDER_REVIEW')
      throw new BadRequestException('Only events in UNDER_REVIEW status can be approved');

    // Compare-and-set on status: if the host edited the event (recalling it to DRAFT) between our
    // read and here, this affects 0 rows and we abort — we never publish content that changed after
    // it was submitted for review.
    const { count } = await this.prisma.event.updateMany({
      where: { id: eventId, status: 'UNDER_REVIEW' },
      data: {
        status: 'PUBLISHED',
        reviewedBy: adminId,
        reviewedAt: new Date(),
      },
    });
    if (count === 0)
      throw new BadRequestException(
        'Event is no longer under review — it may have been edited and must be resubmitted',
      );

    if (event.hostProfileId) {
      await this.syncTotalEventsHosted(event.hostProfileId);
    }

    const hostUser = event.hostProfile?.user;
    const eventTitle = event.title ?? 'Untitled';

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'EVENT_APPROVED',
      entityType: 'EVENT',
      entityId: eventId,
      metadata: { eventTitle },
    });

    if (hostUser) {
      void this.mailQueue.add('event-approved', {
        to: hostUser.email,
        hostName: hostUser.firstName,
        eventTitle,
      }).catch((err) => this.logger.error('Failed to queue event-approved mail', err));
      void this.notificationsService.create(
        hostUser.id,
        'event_approved',
        'Event Approved',
        `Your event "${eventTitle}" has been approved and is now live.`,
      ).catch((err) => this.logger.error('Failed to create event_approved notification', err));
    }

    return { message: 'Event approved successfully' };
  }

  private normalizeTicketedPosterKey(rawKey: string): string {
    const trimmed = rawKey.trim();
    if (!trimmed || /^https?:\/\//i.test(trimmed) || trimmed.includes('..')) {
      throw new BadRequestException('Invalid event poster key');
    }
    if (!trimmed.startsWith('events/') && !/^hosts\/[^/]+\/event-media\//.test(trimmed)) {
      throw new BadRequestException('Invalid event poster storage key');
    }
    return trimmed;
  }

  async createTicketedEvent(adminId: string, dto: CreateAdminEventDto) {
    const slug = dto.slug.trim().toLowerCase();
    if (!/^[a-z0-9-]{3,40}$/.test(slug)) {
      throw new BadRequestException('Slug must be 3-40 characters of lowercase letters, digits, or hyphens');
    }

    const extraReserved = this.configService.get<string[]>('reservedEventSlugs') ?? [];
    if (DEFAULT_RESERVED_EVENT_SLUGS.has(slug) || extraReserved.includes(slug)) {
      throw new BadRequestException(`Slug "${slug}" is reserved and cannot be used`);
    }

    if (!parseTimeOfDay(dto.startTime)) {
      throw new BadRequestException(`Invalid startTime format: "${dto.startTime}"`);
    }
    if (!parseTimeOfDay(dto.endTime)) {
      throw new BadRequestException(`Invalid endTime format: "${dto.endTime}"`);
    }

    const eventDate = new Date(dto.eventDate);
    const endDate = dto.endDate ? new Date(dto.endDate) : null;
    if (endDate && endDate < eventDate) {
      throw new BadRequestException('endDate cannot be before eventDate');
    }

    const posterKey = dto.posterKey?.trim() ? this.normalizeTicketedPosterKey(dto.posterKey) : null;
    const pdfBannerKey = dto.pdfBannerKey?.trim()
      ? this.normalizeTicketedPosterKey(dto.pdfBannerKey)
      : null;

    const existingSlug = await this.prisma.event.findUnique({
      where: { slug },
      select: { id: true },
    });
    if (existingSlug) {
      throw new ConflictException(`Slug "${slug}" is already in use`);
    }

    const isFree = dto.tickets.every((t) => t.price === 0);

    const created = await this.prisma.$transaction(async (tx) => {
      return tx.event.create({
        data: {
          kind: EventKind.TICKETED_ONLY,
          hostProfileId: null,
          slug,
          title: dto.title.trim(),
          description: dto.description?.trim() || null,
          eventDate,
          endDate,
          startTime: dto.startTime.trim(),
          endTime: dto.endTime.trim(),
          venueName: dto.venueName.trim(),
          fullAddress: dto.fullAddress?.trim() || null,
          city: dto.city.trim(),
          latitude: dto.latitude ?? null,
          longitude: dto.longitude ?? null,
          status: EventStatus.PUBLISHED,
          visibility: Visibility.PUBLIC,
          isFree,
          platformFeeWaived: true,
          reviewedBy: adminId,
          reviewedAt: new Date(),
          tickets: {
            create: dto.tickets.map((t) => ({
              name: t.name.trim(),
              price: t.price,
              isFree: t.price === 0,
              totalCapacity: t.totalCapacity,
              description: t.description?.trim() || null,
            })),
          },
          ...(posterKey || pdfBannerKey
            ? {
                media: {
                  create: [
                    ...(posterKey ? [{ url: posterKey, type: MediaType.COVER, order: 0 }] : []),
                    ...(pdfBannerKey ? [{ url: pdfBannerKey, type: MediaType.GALLERY, order: 0 }] : []),
                  ],
                },
              }
            : {}),
        },
        include: {
          tickets: true,
          media: { orderBy: { order: 'asc' } },
        },
      });
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'EVENT_CREATED',
      entityType: 'EVENT',
      entityId: created.id,
      metadata: {
        kind: EventKind.TICKETED_ONLY,
        slug: created.slug,
        title: created.title,
        tierCount: created.tickets.length,
        hasPoster: Boolean(posterKey),
      },
    });

    return created;
  }

  async updateTicketedEvent(eventId: string, adminId: string, dto: UpdateAdminEventDto) {
    const existing = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: {
        tickets: {
          include: {
            _count: { select: { orderItems: true } },
            communityTicketCaps: { select: { maxTickets: true } },
          },
        },
      },
    });
    if (!existing) throw new NotFoundException('Event not found');
    if (existing.kind !== EventKind.TICKETED_ONLY) {
      throw new BadRequestException('Only Ticketed Events can be edited from this endpoint');
    }

    let nextSlug: string | undefined;
    if (dto.slug !== undefined) {
      const normalizedSlug = dto.slug.trim().toLowerCase();
      if (!/^[a-z0-9-]{3,40}$/.test(normalizedSlug)) {
        throw new BadRequestException(
          'Slug must be 3-40 characters of lowercase letters, digits, or hyphens',
        );
      }
      const extraReserved = this.configService.get<string[]>('reservedEventSlugs') ?? [];
      if (DEFAULT_RESERVED_EVENT_SLUGS.has(normalizedSlug) || extraReserved.includes(normalizedSlug)) {
        throw new BadRequestException(`Slug "${normalizedSlug}" is reserved and cannot be used`);
      }
      if (normalizedSlug !== existing.slug) {
        const collision = await this.prisma.event.findUnique({
          where: { slug: normalizedSlug },
          select: { id: true },
        });
        if (collision && collision.id !== eventId) {
          throw new ConflictException(`Slug "${normalizedSlug}" is already in use`);
        }
      }
      nextSlug = normalizedSlug;
    }

    if (dto.startTime !== undefined && !parseTimeOfDay(dto.startTime)) {
      throw new BadRequestException(`Invalid startTime format: "${dto.startTime}"`);
    }
    if (dto.endTime !== undefined && !parseTimeOfDay(dto.endTime)) {
      throw new BadRequestException(`Invalid endTime format: "${dto.endTime}"`);
    }

    const effEventDate = dto.eventDate ? new Date(dto.eventDate) : existing.eventDate;
    const effEndDate =
      dto.endDate === null
        ? null
        : dto.endDate
          ? new Date(dto.endDate)
          : existing.endDate;
    if (effEndDate && effEventDate && effEndDate < effEventDate) {
      throw new BadRequestException('endDate cannot be before eventDate');
    }

    const nextPosterKey =
      dto.posterKey === undefined
        ? undefined
        : dto.posterKey === null || dto.posterKey.trim() === ''
          ? null
          : this.normalizeTicketedPosterKey(dto.posterKey);

    const nextPdfBannerKey =
      dto.pdfBannerKey === undefined
        ? undefined
        : dto.pdfBannerKey === null || dto.pdfBannerKey.trim() === ''
          ? null
          : this.normalizeTicketedPosterKey(dto.pdfBannerKey);

    const existingById = new Map(existing.tickets.map((t) => [t.id, t]));
    const eventHasSoldTickets = existing.tickets.some((ticket) => ticket.soldCount > 0);
    if (dto.tickets) {
      const keepIds = new Set(dto.tickets.map((t) => t.id).filter((id): id is string => Boolean(id)));
      for (const oldTicket of existing.tickets) {
        if (!keepIds.has(oldTicket.id) && (oldTicket.soldCount > 0 || oldTicket._count.orderItems > 0)) {
          throw new BadRequestException(
            `Cannot remove tier "${oldTicket.name}" because it already has sold tickets or orders`,
          );
        }
      }
      for (const t of dto.tickets) {
        if (t.id) {
          const prev = existingById.get(t.id);
          if (!prev) {
            throw new BadRequestException(`Ticket tier ${t.id} does not belong to this event`);
          }
          if (t.totalCapacity < prev.soldCount) {
            throw new BadRequestException(
              `Capacity for "${t.name}" cannot be reduced below sold count (${prev.soldCount})`,
            );
          }
          const allocatedSum = (prev.communityTicketCaps ?? []).reduce(
            (sum, c) => sum + (c.maxTickets ?? 0),
            0,
          );
          if (t.totalCapacity < allocatedSum) {
            throw new BadRequestException(
              `Capacity for "${t.name}" cannot be reduced below total allocated community caps (${allocatedSum})`,
            );
          }
        }
      }
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      if (dto.tickets) {
        const keepIds = new Set(dto.tickets.map((t) => t.id).filter((id): id is string => Boolean(id)));
        const toDeleteIds = existing.tickets.filter((t) => !keepIds.has(t.id)).map((t) => t.id);
        if (toDeleteIds.length > 0) {
          await tx.eventTicket.deleteMany({ where: { id: { in: toDeleteIds } } });
        }
        const newlyCreatedTicketIds: string[] = [];
        for (const t of dto.tickets) {
          if (t.id) {
            await tx.eventTicket.update({
              where: { id: t.id },
              data: {
                name: t.name.trim(),
                price: t.price,
                isFree: t.price === 0,
                totalCapacity: t.totalCapacity,
                description: t.description?.trim() || null,
              },
            });
          } else {
            const createdTier = await tx.eventTicket.create({
              data: {
                eventId,
                name: t.name.trim(),
                price: t.price,
                isFree: t.price === 0,
                totalCapacity: t.totalCapacity,
                description: t.description?.trim() || null,
              },
              select: { id: true },
            });
            newlyCreatedTicketIds.push(createdTier.id);
          }
        }
        if (newlyCreatedTicketIds.length > 0) {
          const eligibilities = await tx.communityEventEligibility.findMany({
            where: { eventId },
            select: { id: true },
          });
          if (eligibilities.length > 0) {
            await tx.communityEventTicketCap.createMany({
              data: eligibilities.flatMap((el) =>
                newlyCreatedTicketIds.map((ticketId) => ({
                  eligibilityId: el.id,
                  ticketId,
                  maxTickets: null,
                  soldCount: 0,
                })),
              ),
              skipDuplicates: true,
            });
          }
        }
      }

      if (nextPosterKey !== undefined) {
        await tx.eventMedia.deleteMany({ where: { eventId, type: MediaType.COVER } });
        if (nextPosterKey !== null) {
          await tx.eventMedia.create({
            data: { eventId, url: nextPosterKey, type: MediaType.COVER, order: 0 },
          });
        }
      }

      if (nextPdfBannerKey !== undefined) {
        await tx.eventMedia.deleteMany({ where: { eventId, type: MediaType.GALLERY } });
        if (nextPdfBannerKey !== null) {
          await tx.eventMedia.create({
            data: { eventId, url: nextPdfBannerKey, type: MediaType.GALLERY, order: 0 },
          });
        }
      }

      const dateOrTimeChanged =
        dto.eventDate !== undefined || dto.endDate !== undefined || dto.endTime !== undefined;
      const effectiveEnd = effEndDate ?? effEventDate;
      const eventCutoff = effectiveEnd
        ? new Date(
            Date.UTC(
              effectiveEnd.getUTCFullYear(),
              effectiveEnd.getUTCMonth(),
              effectiveEnd.getUTCDate() + 1,
            ),
          )
        : null;
      const isNowInFuture = Boolean(eventCutoff && eventCutoff > new Date());
      const shouldReactivate = dateOrTimeChanged && isNowInFuture;

      if (shouldReactivate) {
        // Clear expired ticket saleEndDate so tiers become purchasable again.
        if (typeof (tx as any).eventTicket?.updateMany === 'function') {
          await tx.eventTicket.updateMany({
            where: { eventId, saleEndDate: { lt: new Date() } },
            data: { saleEndDate: null },
          });
        }
        // Extend active scanner session expiries to match the new event end.
        if (typeof (tx as any).eventScannerSession?.updateMany === 'function') {
          const now = new Date();
          const effEndTime = dto.endTime !== undefined ? dto.endTime.trim() : existing.endTime;
          const computedEnd = getEventEndAt({
            eventDate: effEventDate,
            endDate: effEndDate,
            startTime: dto.startTime !== undefined ? dto.startTime.trim() : existing.startTime,
            endTime: effEndTime,
          });
          const minExpiry = new Date(now.getTime() + 24 * 60 * 60 * 1000);
          const nextExpiry = computedEnd
            ? new Date(Math.max(computedEnd.getTime() + 60 * 60 * 1000, minExpiry.getTime()))
            : minExpiry;
          await tx.eventScannerSession.updateMany({
            where: { eventId, isActive: true },
            data: { expiresAt: nextExpiry },
          });
        }
      }

      return tx.event.update({
        where: { id: eventId },
        data: {
          ...(shouldReactivate && existing.status === EventStatus.COMPLETED
            ? { status: EventStatus.PUBLISHED }
            : {}),
          ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
          ...(dto.description !== undefined ? { description: dto.description?.trim() || null } : {}),
          ...(dto.eventDate !== undefined ? { eventDate: new Date(dto.eventDate) } : {}),
          ...(dto.endDate !== undefined
            ? { endDate: dto.endDate ? new Date(dto.endDate) : null }
            : {}),
          ...(dto.startTime !== undefined ? { startTime: dto.startTime.trim() } : {}),
          ...(dto.endTime !== undefined ? { endTime: dto.endTime.trim() } : {}),
          ...(dto.venueName !== undefined ? { venueName: dto.venueName.trim() } : {}),
          ...(dto.fullAddress !== undefined ? { fullAddress: dto.fullAddress?.trim() || null } : {}),
          ...(dto.city !== undefined ? { city: dto.city.trim() } : {}),
          ...(dto.latitude !== undefined ? { latitude: dto.latitude } : {}),
          ...(dto.longitude !== undefined ? { longitude: dto.longitude } : {}),
          ...(nextSlug !== undefined ? { slug: nextSlug } : {}),
          ...(dto.tickets ? { isFree: dto.tickets.every((t) => t.price === 0) } : {}),
        },
        include: {
          tickets: true,
          media: { orderBy: { order: 'asc' } },
        },
      });
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'EVENT_PUBLISHED',
      entityType: 'EVENT',
      entityId: eventId,
      metadata: { updatedTicketedEvent: true, title: updated.title, slug: updated.slug },
    });

    return updated;
  }

  async deleteTicketedEvent(eventId: string, adminId: string) {
    const existing = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        kind: true,
        title: true,
        slug: true,
        _count: { select: { orders: true } },
        coupons: {
          select: {
            id: true,
            code: true,
            usageCount: true,
            _count: { select: { redemptions: true, orderUsages: true } },
          },
        },
      },
    });
    if (!existing) throw new NotFoundException('Event not found');
    if (existing.kind !== EventKind.TICKETED_ONLY) {
      throw new BadRequestException('Only Ticketed Events can be deleted from this endpoint');
    }
    if (existing._count.orders > 0) {
      throw new BadRequestException(
        'Cannot delete a Ticketed Event that has existing orders. Cancel it instead.',
      );
    }

    const usedCoupon = existing.coupons.find(
      (c) => c.usageCount > 0 || c._count.redemptions > 0 || c._count.orderUsages > 0,
    );
    if (usedCoupon) {
      throw new BadRequestException(
        `Cannot delete event because coupon "${usedCoupon.code}" has already been used.`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      if (existing.coupons.length > 0) {
        await tx.coupon.deleteMany({ where: { eventId } });
      }
      await tx.event.delete({ where: { id: eventId } });
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'EVENT_CANCELLED',
      entityType: 'EVENT',
      entityId: eventId,
      metadata: { deletedTicketedEvent: true, title: existing.title, slug: existing.slug },
    });

    return { message: 'Ticketed event deleted successfully' };
  }

  // ── Community Ticketed Event Eligibility & Coupon Community Linking ───────

  private generateCommunityCode(): string {
    let code = '';
    for (let i = 0; i < COMMUNITY_CODE_LENGTH; i++) {
      code += COMMUNITY_CODE_ALPHABET[crypto.randomInt(0, COMMUNITY_CODE_ALPHABET.length)];
    }
    return code;
  }

  private formatEligibilityRow(
    row: {
      id: string;
      eventId: string;
      hostProfileId: string | null;
      partnerName?: string | null;
      isPartner?: boolean;
      isComplimentary?: boolean;
      communityCode: string;
      maxTickets: number | null;
      soldCount: number;
      isActive: boolean;
      createdAt: Date;
      updatedAt: Date;
      hostProfile: {
        id: string;
        displayName: string | null;
        communityName: string | null;
        user: { id: string; firstName: string; lastName: string; email: string | null };
      } | null;
      ticketCaps?: Array<{
        ticketId: string;
        maxTickets: number | null;
        soldCount: number;
      }>;
    },
    eventTiers?: Array<{ id: string; name: string; price: unknown; totalCapacity: number; soldCount: number }>,
    allocatedByTicketId?: Map<string, number>,
  ) {
    const capByTicketId = new Map((row.ticketCaps ?? []).map((c) => [c.ticketId, c]));
    const tierCaps = (eventTiers ?? []).map((t) => {
      const cap = capByTicketId.get(t.id);
      return {
        ticketId: t.id,
        tierName: t.name,
        tierPrice: Number(t.price),
        totalCapacity: t.totalCapacity,
        eventSoldCount: t.soldCount,
        maxTickets: cap?.maxTickets ?? null,
        soldCount: cap?.soldCount ?? 0,
        allocatedAcrossAll: allocatedByTicketId?.get(t.id) ?? (cap?.maxTickets ?? 0),
      };
    });

    const isPartnerRow = Boolean(row.isPartner || !row.hostProfileId);
    const displayName = isPartnerRow
      ? row.partnerName || 'Partner'
      : row.hostProfile?.communityName || row.hostProfile?.displayName || 'Unnamed Community';

    return {
      id: row.id,
      eventId: row.eventId,
      hostProfileId: row.hostProfileId,
      partnerName: row.partnerName ?? null,
      isPartner: isPartnerRow,
      isComplimentary: isPartnerRow && Boolean(row.isComplimentary),
      communityName: displayName,
      communityCode: row.communityCode,
      maxTickets: row.maxTickets,
      soldCount: row.soldCount,
      isActive: row.isActive,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      hostProfile: row.hostProfile,
      tierCaps,
    };
  }

  private normalizeManualCommunityCode(rawCode: string): string {
    const code = rawCode.trim().toUpperCase();
    if (!/^[A-Z0-9_-]{3,32}$/.test(code)) {
      throw new BadRequestException(
        'Community code must be 3-32 characters using only letters, numbers, hyphens, or underscores',
      );
    }
    return code;
  }

  private validateRequestedTierCaps(
    tierCapsInput: Array<{ ticketId: string; maxTickets: number | null }> | undefined,
    eventTiers: Array<{ id: string; name: string; totalCapacity: number }>,
  ): Map<string, number | null> {
    const tierIds = new Set(eventTiers.map((t) => t.id));
    const capMap = new Map<string, number | null>();
    for (const item of tierCapsInput ?? []) {
      if (capMap.has(item.ticketId)) {
        throw new BadRequestException('Duplicate ticket tier in tierCaps');
      }
      if (!tierIds.has(item.ticketId)) {
        throw new BadRequestException(`Ticket tier ${item.ticketId} does not belong to this event`);
      }
      capMap.set(item.ticketId, item.maxTickets ?? null);
    }
    return capMap;
  }

  async addPartnerPassEligibility(eventId: string, dto: CreatePartnerPassDto) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, kind: true },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.kind !== 'TICKETED_ONLY') {
      throw new BadRequestException('Partner passes are only available for Ticketed Events');
    }

    const partnerName = dto.partnerName.trim();
    if (!partnerName) {
      throw new BadRequestException('Partner name is required');
    }

    return this.prisma.$transaction(async (tx) => {
      if (typeof (tx as any).$queryRaw === 'function') {
        await (tx as any).$queryRaw`
          SELECT id FROM event_tickets WHERE "eventId" = ${eventId} ORDER BY id ASC FOR UPDATE
        `;
      }

      const eventTiers = await tx.eventTicket.findMany({
        where: { eventId },
        select: { id: true, name: true, price: true, totalCapacity: true, soldCount: true },
      });
      const requestedCapMap = this.validateRequestedTierCaps(dto.tierCaps, eventTiers);

      const existingAll = await tx.communityEventEligibility.findMany({
        where: { eventId },
        select: {
          communityCode: true,
          ticketCaps: { select: { ticketId: true, maxTickets: true, soldCount: true } },
        },
      });
      const existingCodes = new Set(existingAll.map((r) => r.communityCode));

      const allocatedByTicketId = new Map<string, number>();
      for (const el of existingAll) {
        for (const c of el.ticketCaps ?? []) {
          if (c.maxTickets !== null) {
            allocatedByTicketId.set(c.ticketId, (allocatedByTicketId.get(c.ticketId) ?? 0) + c.maxTickets);
          }
        }
      }

      // Enforce invariant: total finite caps across all communities & partners <= EventTicket.totalCapacity
      for (const tier of eventTiers) {
        const perCap = requestedCapMap.get(tier.id);
        if (perCap !== undefined && perCap !== null && perCap > 0) {
          const currentAllocated = allocatedByTicketId.get(tier.id) ?? 0;
          const projectedTotal = currentAllocated + perCap;
          if (projectedTotal > tier.totalCapacity) {
            const remainingAllocatable = Math.max(0, tier.totalCapacity - currentAllocated);
            throw new BadRequestException(
              `Total allocated cap for "${tier.name}" (${projectedTotal}) cannot exceed its total capacity (${tier.totalCapacity}). Remaining unallocated: ${remainingAllocatable}.`,
            );
          }
        }
      }

      let code: string;
      if (dto.communityCode?.trim()) {
        code = this.normalizeManualCommunityCode(dto.communityCode);
        if (existingCodes.has(code)) {
          throw new ConflictException(`Access code "${code}" is already in use for this event`);
        }
      } else {
        code = this.generateCommunityCode();
        let attempts = 0;
        while (existingCodes.has(code) && attempts < 20) {
          code = this.generateCommunityCode();
          attempts += 1;
        }
        if (existingCodes.has(code)) {
          throw new ConflictException('Could not generate a unique partner code, please try again');
        }
      }

      const positiveSum = Array.from(requestedCapMap.values()).reduce<number>(
        (sum, v) => sum + (v !== null && v > 0 ? v : 0),
        0,
      );
      if (positiveSum <= 0 && !dto.maxTickets) {
        throw new BadRequestException('Allocate at least 1 pass in at least one ticket category');
      }

      const created = await tx.communityEventEligibility.create({
        data: {
          eventId,
          hostProfileId: null,
          partnerName,
          isPartner: true,
          isComplimentary: true,
          communityCode: code,
          maxTickets: dto.maxTickets ?? (positiveSum > 0 ? positiveSum : null),
          isActive: true,
          ticketCaps: {
            create: eventTiers.map((t) => ({
              ticketId: t.id,
              maxTickets: requestedCapMap.has(t.id) ? requestedCapMap.get(t.id)! : 0,
              soldCount: 0,
            })),
          },
        },
        include: {
          ticketCaps: { select: { ticketId: true, maxTickets: true, soldCount: true } },
        },
      });

      for (const c of created.ticketCaps ?? []) {
        if (c.maxTickets !== null) {
          allocatedByTicketId.set(c.ticketId, (allocatedByTicketId.get(c.ticketId) ?? 0) + c.maxTickets);
        }
      }

      return this.formatEligibilityRow({ ...created, hostProfile: null }, eventTiers, allocatedByTicketId);
    });
  }

  async addEventEligibility(eventId: string, dto: AddEventEligibilityDto) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, kind: true },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.kind !== EventKind.TICKETED_ONLY) {
      throw new BadRequestException('Eligibility can only be configured for Ticketed Events');
    }

    const uniqueHostIds = [...new Set(dto.hostProfileIds)];
    const hosts = await this.prisma.hostProfile.findMany({
      where: { id: { in: uniqueHostIds } },
      select: { id: true },
    });
    if (hosts.length !== uniqueHostIds.length) {
      throw new BadRequestException('One or more community (hostProfileId) IDs do not exist');
    }

    return this.prisma.$transaction(async (tx) => {
      if (typeof (tx as any).$queryRaw === 'function') {
        await (tx as any).$queryRaw`
          SELECT id FROM event_tickets WHERE "eventId" = ${eventId} ORDER BY id ASC FOR UPDATE
        `;
      }

      const [eventTiers, existing, existingCaps] = await Promise.all([
        tx.eventTicket.findMany({
          where: { eventId },
          orderBy: { price: 'asc' },
          select: { id: true, name: true, price: true, totalCapacity: true, soldCount: true },
        }),
        tx.communityEventEligibility.findMany({
          where: { eventId },
          select: { hostProfileId: true, communityCode: true },
        }),
        tx.communityEventTicketCap.findMany({
          where: { eligibility: { eventId } },
          select: { ticketId: true, maxTickets: true },
        }),
      ]);

      const existingHostSet = new Set(existing.map((e) => e.hostProfileId));
      const usedCodes = new Set(existing.map((e) => e.communityCode));
      const toCreate = uniqueHostIds.filter((id) => !existingHostSet.has(id));
      if (toCreate.length === 0) {
        return [];
      }

      const requestedCaps = this.validateRequestedTierCaps(dto.tierCaps, eventTiers);
      const allocatedByTicketId = new Map<string, number>();
      for (const cap of existingCaps) {
        if (cap.maxTickets !== null) {
          allocatedByTicketId.set(
            cap.ticketId,
            (allocatedByTicketId.get(cap.ticketId) ?? 0) + cap.maxTickets,
          );
        }
      }

      // Enforce invariant: total finite caps across all communities <= EventTicket.totalCapacity
      for (const tier of eventTiers) {
        const perCommunityCap = requestedCaps.get(tier.id) ?? null;
        if (perCommunityCap === null) continue;
        const currentAllocated = allocatedByTicketId.get(tier.id) ?? 0;
        const projectedTotal = currentAllocated + perCommunityCap * toCreate.length;
        if (projectedTotal > tier.totalCapacity) {
          const remainingAllocatable = Math.max(0, tier.totalCapacity - currentAllocated);
          throw new BadRequestException(
            `Total allocated cap for "${tier.name}" (${projectedTotal}) cannot exceed its total capacity (${tier.totalCapacity}). Remaining unallocated: ${remainingAllocatable}.`,
          );
        }
        allocatedByTicketId.set(tier.id, projectedTotal);
      }

      const createdRows = [];
      for (const hostProfileId of toCreate) {
        const rawCustomCode = dto.customCodes?.[hostProfileId];
        let code: string;
        if (typeof rawCustomCode === 'string' && rawCustomCode.trim() !== '') {
          code = this.normalizeManualCommunityCode(rawCustomCode);
          if (usedCodes.has(code)) {
            throw new ConflictException(
              `Community code "${code}" is already in use for this event`,
            );
          }
        } else {
          code = this.generateCommunityCode();
          for (let attempt = 0; attempt < 25 && usedCodes.has(code); attempt++) {
            code = this.generateCommunityCode();
          }
          if (usedCodes.has(code)) {
            throw new ConflictException('Failed to generate a unique community code; please try again');
          }
        }
        usedCodes.add(code);

        const created = await tx.communityEventEligibility.create({
          data: {
            eventId,
            hostProfileId,
            communityCode: code,
            maxTickets: dto.maxTickets ?? null,
            isActive: true,
            ...(eventTiers.length > 0
              ? {
                  ticketCaps: {
                    create: eventTiers.map((tier) => ({
                      ticketId: tier.id,
                      maxTickets: requestedCaps.get(tier.id) ?? null,
                      soldCount: 0,
                    })),
                  },
                }
              : {}),
          },
          include: {
            hostProfile: {
              select: {
                id: true,
                displayName: true,
                communityName: true,
                user: { select: { id: true, firstName: true, lastName: true, email: true } },
              },
            },
            ticketCaps: {
              select: { ticketId: true, maxTickets: true, soldCount: true },
            },
          },
        });
        createdRows.push(this.formatEligibilityRow(created, eventTiers, allocatedByTicketId));
      }

      return createdRows;
    });
  }

  async listEventEligibility(eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, kind: true },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.kind !== EventKind.TICKETED_ONLY) {
      throw new BadRequestException('Eligibility is only available for Ticketed Events');
    }

    const [eventTiers, rows] = await Promise.all([
      this.prisma.eventTicket.findMany({
        where: { eventId },
        orderBy: { price: 'asc' },
        select: { id: true, name: true, price: true, totalCapacity: true, soldCount: true },
      }),
      this.prisma.communityEventEligibility.findMany({
        where: { eventId },
        include: {
          hostProfile: {
            select: {
              id: true,
              displayName: true,
              communityName: true,
              user: { select: { id: true, firstName: true, lastName: true, email: true } },
            },
          },
          ticketCaps: {
            select: { ticketId: true, maxTickets: true, soldCount: true },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    const allocatedByTicketId = new Map<string, number>();
    for (const r of rows) {
      for (const c of r.ticketCaps) {
        if (c.maxTickets !== null) {
          allocatedByTicketId.set(c.ticketId, (allocatedByTicketId.get(c.ticketId) ?? 0) + c.maxTickets);
        }
      }
    }

    return rows.map((r) => this.formatEligibilityRow(r, eventTiers, allocatedByTicketId));
  }

  async updateEventEligibility(eventId: string, eligibilityId: string, dto: UpdateEventEligibilityDto) {
    return this.prisma.$transaction(async (tx) => {
      if (typeof (tx as any).$queryRaw === 'function') {
        await (tx as any).$queryRaw`
          SELECT id FROM event_tickets WHERE "eventId" = ${eventId} ORDER BY id ASC FOR UPDATE
        `;
      }

      const [existing, eventTiers, allCaps] = await Promise.all([
        tx.communityEventEligibility.findFirst({
          where: { id: eligibilityId, eventId },
          include: { event: { select: { kind: true } } },
        }),
        tx.eventTicket.findMany({
          where: { eventId },
          orderBy: { price: 'asc' },
          select: { id: true, name: true, price: true, totalCapacity: true, soldCount: true },
        }),
        tx.communityEventTicketCap.findMany({
          where: { eligibility: { eventId } },
          select: { eligibilityId: true, ticketId: true, maxTickets: true, soldCount: true },
        }),
      ]);

      if (!existing) throw new NotFoundException('Eligibility record not found');
      if (existing.event.kind !== EventKind.TICKETED_ONLY) {
        throw new BadRequestException('Eligibility can only be updated for Ticketed Events');
      }

      if (dto.maxTickets !== undefined && dto.maxTickets !== null && dto.maxTickets < existing.soldCount) {
        throw new BadRequestException(
          `maxTickets (${dto.maxTickets}) cannot be set below current soldCount (${existing.soldCount})`,
        );
      }

      let nextCommunityCode: string | undefined;
      if (dto.communityCode !== undefined) {
        nextCommunityCode = this.normalizeManualCommunityCode(dto.communityCode);
        const duplicate = await tx.communityEventEligibility.findFirst({
          where: {
            eventId,
            communityCode: nextCommunityCode,
            NOT: { id: eligibilityId },
          },
          select: { id: true },
        });
        if (duplicate) {
          throw new ConflictException(
            `Community code "${nextCommunityCode}" is already in use for this event`,
          );
        }
      }

      const otherAllocatedByTicketId = new Map<string, number>();
      const selfCapByTicketId = new Map<string, { maxTickets: number | null; soldCount: number }>();
      for (const c of allCaps) {
        if (c.eligibilityId === eligibilityId) {
          selfCapByTicketId.set(c.ticketId, { maxTickets: c.maxTickets, soldCount: c.soldCount });
        } else if (c.maxTickets !== null) {
          otherAllocatedByTicketId.set(
            c.ticketId,
            (otherAllocatedByTicketId.get(c.ticketId) ?? 0) + c.maxTickets,
          );
        }
      }

      if (dto.tierCaps) {
        const requestedCaps = this.validateRequestedTierCaps(dto.tierCaps, eventTiers);
        const tierById = new Map(eventTiers.map((t) => [t.id, t]));

        for (const [ticketId, nextCap] of requestedCaps.entries()) {
          const tier = tierById.get(ticketId)!;
          const existingCap = selfCapByTicketId.get(ticketId);
          const currentSold = existingCap?.soldCount ?? 0;

          if (nextCap !== null) {
            if (nextCap < currentSold) {
              throw new BadRequestException(
                `Cap for "${tier.name}" (${nextCap}) cannot be set below sold count (${currentSold})`,
              );
            }
            const otherSum = otherAllocatedByTicketId.get(ticketId) ?? 0;
            if (otherSum + nextCap > tier.totalCapacity) {
              const remainingAllocatable = Math.max(0, tier.totalCapacity - otherSum);
              throw new BadRequestException(
                `Total allocated cap for "${tier.name}" (${otherSum + nextCap}) cannot exceed its total capacity (${tier.totalCapacity}). Remaining unallocated: ${remainingAllocatable}.`,
              );
            }
          }

          await tx.communityEventTicketCap.upsert({
            where: {
              eligibilityId_ticketId: { eligibilityId, ticketId },
            },
            update: { maxTickets: nextCap },
            create: {
              eligibilityId,
              ticketId,
              maxTickets: nextCap,
              soldCount: 0,
            },
          });
          selfCapByTicketId.set(ticketId, { maxTickets: nextCap, soldCount: currentSold });
        }
      }

      let updated;
      try {
        updated = await tx.communityEventEligibility.update({
          where: { id: eligibilityId },
          data: {
            ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
            ...(dto.maxTickets !== undefined ? { maxTickets: dto.maxTickets } : {}),
            ...(nextCommunityCode !== undefined ? { communityCode: nextCommunityCode } : {}),
          },
          include: {
            hostProfile: {
              select: {
                id: true,
                displayName: true,
                communityName: true,
                user: { select: { id: true, firstName: true, lastName: true, email: true } },
              },
            },
            ticketCaps: {
              select: { ticketId: true, maxTickets: true, soldCount: true },
            },
          },
        });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          throw new ConflictException(
            `Community code "${nextCommunityCode}" is already in use for this event`,
          );
        }
        throw err;
      }

      const finalAllocatedByTicketId = new Map<string, number>();
      for (const tier of eventTiers) {
        const selfMax = selfCapByTicketId.get(tier.id)?.maxTickets ?? 0;
        const otherMax = otherAllocatedByTicketId.get(tier.id) ?? 0;
        finalAllocatedByTicketId.set(tier.id, selfMax + otherMax);
      }

      return this.formatEligibilityRow(updated, eventTiers, finalAllocatedByTicketId);
    });
  }

  async regenerateEligibilityCode(eventId: string, eligibilityId: string) {
    const existing = await this.prisma.communityEventEligibility.findFirst({
      where: { id: eligibilityId, eventId },
      include: { event: { select: { kind: true } } },
    });
    if (!existing) throw new NotFoundException('Eligibility record not found');
    if (existing.event.kind !== EventKind.TICKETED_ONLY) {
      throw new BadRequestException('Codes can only be regenerated for Ticketed Events');
    }

    for (let attempt = 0; attempt < 15; attempt++) {
      const nextCode = this.generateCommunityCode();
      if (nextCode === existing.communityCode) continue;

      try {
        const updated = await this.prisma.communityEventEligibility.update({
          where: { id: eligibilityId },
          data: { communityCode: nextCode },
          include: {
            hostProfile: {
              select: {
                id: true,
                displayName: true,
                communityName: true,
                user: { select: { id: true, firstName: true, lastName: true, email: true } },
              },
            },
          },
        });
        return this.formatEligibilityRow(updated);
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          continue;
        }
        throw err;
      }
    }

    throw new ConflictException('Failed to generate a unique community code; please try again');
  }

  // For a TICKETED_ONLY event, a coupon is usable only by linked communities;
  // a coupon with no links is unusable (enforced at checkout later, not now).
  async setCouponCommunities(couponId: string, dto: SetCouponCommunitiesDto) {
    const coupon = await this.prisma.coupon.findUnique({
      where: { id: couponId },
      include: {
        event: { select: { id: true, kind: true } },
      },
    });
    if (!coupon) throw new NotFoundException('Coupon not found');
    if (!coupon.event || coupon.event.kind !== EventKind.TICKETED_ONLY) {
      throw new BadRequestException('Community linking is only allowed for coupons tied to a Ticketed Event');
    }

    const uniqueHostIds = [...new Set(dto.hostProfileIds)];
    if (uniqueHostIds.length > 0) {
      const eligible = await this.prisma.communityEventEligibility.findMany({
        where: {
          eventId: coupon.event.id,
          hostProfileId: { in: uniqueHostIds },
        },
        select: { hostProfileId: true },
      });
      const eligibleSet = new Set(eligible.map((e) => e.hostProfileId));
      const ineligible = uniqueHostIds.filter((id) => !eligibleSet.has(id));
      if (ineligible.length > 0) {
        throw new BadRequestException(
          'All linked communities must already be eligible for this coupon’s Ticketed Event',
        );
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.communityCouponEligibility.deleteMany({ where: { couponId } });
      if (uniqueHostIds.length > 0) {
        await tx.communityCouponEligibility.createMany({
          data: uniqueHostIds.map((hostProfileId) => ({ couponId, hostProfileId })),
        });
      }
    });

    return this.getCouponCommunities(couponId);
  }

  async getCouponCommunities(couponId: string) {
    const coupon = await this.prisma.coupon.findUnique({
      where: { id: couponId },
      select: { id: true, eventId: true },
    });
    if (!coupon) throw new NotFoundException('Coupon not found');

    const links = await this.prisma.communityCouponEligibility.findMany({
      where: { couponId },
      include: {
        hostProfile: {
          select: {
            id: true,
            displayName: true,
            communityName: true,
            user: { select: { id: true, firstName: true, lastName: true, email: true } },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    return {
      couponId: coupon.id,
      eventId: coupon.eventId,
      communities: links.map((l) => ({
        id: l.id,
        hostProfileId: l.hostProfileId,
        communityName: l.hostProfile.communityName || l.hostProfile.displayName || 'Unnamed Community',
        displayName: l.hostProfile.displayName,
        email: l.hostProfile.user.email,
      })),
    };
  }

  private roundMoney(value: unknown): number {
    return Math.round(Number(value ?? 0) * 100) / 100;
  }

  private escapeCsvCell(value: unknown): string {
    return escapeCsvCell(value);
  }

  private async assertTicketedOnlyEvent(eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, title: true, kind: true, slug: true },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.kind !== EventKind.TICKETED_ONLY) {
      throw new BadRequestException('This endpoint is only available for Ticketed Events');
    }
    return event;
  }

  async getTicketedEventCommunityReports(eventId: string) {
    const event = await this.assertTicketedOnlyEvent(eventId);

    const [eventTiers, eligibilities, eventCoupons, orderTotalsByCommunity, couponGroups, tierGroups, attendeeGroups] =
      await Promise.all([
        this.prisma.eventTicket.findMany({
          where: { eventId },
          orderBy: { price: 'asc' },
          select: { id: true, name: true, price: true, totalCapacity: true, soldCount: true },
        }),
        this.prisma.communityEventEligibility.findMany({
          where: { eventId },
          include: {
            hostProfile: {
              select: { id: true, communityName: true, displayName: true },
            },
            ticketCaps: {
              select: { ticketId: true, maxTickets: true, soldCount: true },
            },
          },
          orderBy: [{ createdAt: 'asc' }],
        }),
        this.prisma.coupon.findMany({
          where: { eventId },
          select: {
            id: true,
            code: true,
            discountType: true,
            discountValue: true,
            isActive: true,
            communityEligibilities: {
              select: { hostProfileId: true },
            },
          },
          orderBy: { createdAt: 'asc' },
        }),
        this.prisma.order.groupBy({
          by: ['communityEligibilityId'],
          where: { eventId, status: OrderStatus.CONFIRMED },
          _sum: { subtotal: true, discountAmount: true, totalAmount: true },
          _count: { _all: true },
        }),
        this.prisma.order.groupBy({
          by: ['communityEligibilityId', 'couponId'],
          where: { eventId, status: OrderStatus.CONFIRMED, couponId: { not: null } },
          _count: { _all: true },
        }),
        this.prisma.$queryRaw<
          Array<{
            communityEligibilityId: string | null;
            tierName: string;
            quantity: bigint | number;
          }>
        >`
          SELECT
            o."communityEligibilityId" AS "communityEligibilityId",
            et.name AS "tierName",
            COALESCE(SUM(oi.quantity), 0)::bigint AS "quantity"
          FROM order_items oi
          INNER JOIN orders o ON o.id = oi."orderId"
          INNER JOIN event_tickets et ON et.id = oi."ticketId"
          WHERE o."eventId" = ${eventId}
            AND o.status::text = 'CONFIRMED'
          GROUP BY o."communityEligibilityId", et.name
          ORDER BY et.name ASC
        `,
        this.prisma.$queryRaw<
          Array<{
            communityEligibilityId: string | null;
            issued: bigint | number;
            scannedCount: bigint | number;
          }>
        >`
          SELECT
            o."communityEligibilityId" AS "communityEligibilityId",
            COUNT(oa.id) FILTER (WHERE oa."cancelledAt" IS NULL)::bigint AS "issued",
            COUNT(oa.id) FILTER (WHERE oa."cancelledAt" IS NULL AND oa."checkedInAt" IS NOT NULL)::bigint AS "scannedCount"
          FROM order_attendees oa
          INNER JOIN order_items oi ON oi.id = oa."orderItemId"
          INNER JOIN orders o ON o.id = oi."orderId"
          WHERE o."eventId" = ${eventId}
            AND o.status::text = 'CONFIRMED'
          GROUP BY o."communityEligibilityId"
        `,
      ]);

    const couponIds = Array.from(
      new Set(couponGroups.map((g) => g.couponId).filter((id): id is string => Boolean(id))),
    );
    const coupons =
      couponIds.length > 0
        ? await this.prisma.coupon.findMany({
          where: { id: { in: couponIds } },
          select: { id: true, code: true },
        })
        : [];
    const couponCodeById = new Map(coupons.map((c) => [c.id, c.code]));

    const UNATTRIBUTED_KEY = '__UNATTRIBUTED__';
    const keyFor = (id: string | null | undefined) => id ?? UNATTRIBUTED_KEY;

    const orderAggMap = new Map(
      orderTotalsByCommunity.map((row) => [
        keyFor(row.communityEligibilityId),
        {
          grossAmount: this.roundMoney(row._sum.subtotal),
          discountGiven: this.roundMoney(row._sum.discountAmount),
          netAmount: this.roundMoney(row._sum.totalAmount),
          orderCount: row._count._all,
        },
      ]),
    );

    const tierMap = new Map<string, Array<{ tierName: string; quantity: number }>>();
    for (const row of tierGroups) {
      const k = keyFor(row.communityEligibilityId);
      const list = tierMap.get(k) ?? [];
      list.push({ tierName: row.tierName, quantity: Number(row.quantity ?? 0) });
      tierMap.set(k, list);
    }

    const couponMap = new Map<string, Array<{ code: string; count: number }>>();
    for (const row of couponGroups) {
      if (!row.couponId) continue;
      const k = keyFor(row.communityEligibilityId);
      const list = couponMap.get(k) ?? [];
      list.push({
        code: couponCodeById.get(row.couponId) ?? row.couponId,
        count: row._count._all,
      });
      couponMap.set(k, list);
    }
    for (const [, list] of couponMap) {
      list.sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
    }

    const attendeeMap = new Map(
      attendeeGroups.map((row) => [
        keyFor(row.communityEligibilityId),
        {
          issued: Number(row.issued ?? 0),
          scannedCount: Number(row.scannedCount ?? 0),
        },
      ]),
    );

    const buildMetrics = (key: string) => {
      const orders = orderAggMap.get(key) ?? {
        grossAmount: 0,
        discountGiven: 0,
        netAmount: 0,
        orderCount: 0,
      };
      const ticketsByTier = tierMap.get(key) ?? [];
      const totalTickets = ticketsByTier.reduce((sum, item) => sum + item.quantity, 0);
      const couponsUsed = couponMap.get(key) ?? [];
      const attendees = attendeeMap.get(key) ?? { issued: 0, scannedCount: 0 };
      return {
        ticketsByTier,
        totalTickets,
        grossAmount: orders.grossAmount,
        discountGiven: orders.discountGiven,
        netAmount: orders.netAmount,
        orderCount: orders.orderCount,
        couponsUsed,
        issued: attendees.issued,
        scannedCount: attendees.scannedCount,
      };
    };

    const communities = eligibilities.map((el) => {
      const metrics = buildMetrics(el.id);
      const usedCountByCode = new Map(metrics.couponsUsed.map((c) => [c.code, c.count]));
      const assignedCoupons = el.hostProfileId
        ? eventCoupons
            .filter((c) => c.communityEligibilities.some((ce) => ce.hostProfileId === el.hostProfileId))
            .map((c) => ({
              id: c.id,
              code: c.code,
              discountType: c.discountType,
              discountValue: c.discountValue,
              isActive: c.isActive,
              usedCount: usedCountByCode.get(c.code) ?? 0,
            }))
        : [];

      const capByTicketId = new Map((el.ticketCaps ?? []).map((c) => [c.ticketId, c]));
      const tierCaps = eventTiers.map((t) => {
        const cap = capByTicketId.get(t.id);
        return {
          ticketId: t.id,
          tierName: t.name,
          totalCapacity: t.totalCapacity,
          maxTickets: cap?.maxTickets ?? null,
          soldCount: cap?.soldCount ?? 0,
        };
      });

      const isPartnerRow = Boolean(el.isPartner || !el.hostProfileId);
      return {
        eligibilityId: el.id,
        hostProfileId: el.hostProfileId,
        partnerName: el.partnerName ?? null,
        isPartner: isPartnerRow,
        isComplimentary: isPartnerRow && Boolean(el.isComplimentary),
        communityName: isPartnerRow
          ? el.partnerName || 'Partner'
          : el.hostProfile?.communityName || el.hostProfile?.displayName || 'Unnamed Community',
        communityCode: el.communityCode,
        isActive: el.isActive,
        maxTickets: el.maxTickets,
        soldCount: el.soldCount,
        tierCaps,
        assignedCoupons,
        ...metrics,
      };
    });

    const unattributed = {
      eligibilityId: null as string | null,
      hostProfileId: null as string | null,
      communityName: 'Unattributed / direct',
      communityCode: null as string | null,
      isActive: true,
      maxTickets: null as number | null,
      soldCount: 0,
      tierCaps: [] as Array<{
        ticketId: string;
        tierName: string;
        totalCapacity: number;
        maxTickets: number | null;
        soldCount: number;
      }>,
      assignedCoupons: [] as Array<{
        id: string;
        code: string;
        discountType: string;
        discountValue: number;
        isActive: boolean;
        usedCount: number;
      }>,
      ...buildMetrics(UNATTRIBUTED_KEY),
    };

    const allRows = [...communities, unattributed];
    const totals = {
      totalTickets: allRows.reduce((sum, r) => sum + r.totalTickets, 0),
      grossAmount: this.roundMoney(allRows.reduce((sum, r) => sum + r.grossAmount, 0)),
      discountGiven: this.roundMoney(allRows.reduce((sum, r) => sum + r.discountGiven, 0)),
      netAmount: this.roundMoney(allRows.reduce((sum, r) => sum + r.netAmount, 0)),
      orderCount: allRows.reduce((sum, r) => sum + r.orderCount, 0),
      issued: allRows.reduce((sum, r) => sum + r.issued, 0),
      scannedCount: allRows.reduce((sum, r) => sum + r.scannedCount, 0),
    };

    return {
      eventId: event.id,
      eventTitle: event.title,
      communities,
      unattributed,
      totals,
    };
  }

  async getTicketedEventOrders(eventId: string, query: ListTicketedEventOrdersQueryDto) {
    const event = await this.assertTicketedOnlyEvent(eventId);
    const communityFilter = query.community ?? query.eligibilityId;

    const where: Prisma.OrderWhereInput = { eventId };
    if (communityFilter) {
      where.communityEligibilityId =
        communityFilter === 'UNATTRIBUTED' ? null : communityFilter;
    }
    if (query.status) {
      where.status = query.status;
    }

    const select = {
      id: true,
      bookingId: true,
      status: true,
      subtotal: true,
      discountAmount: true,
      totalAmount: true,
      buyerPhone: true,
      communityEligibilityId: true,
      createdAt: true,
      confirmedAt: true,
      user: {
        select: { firstName: true, lastName: true, email: true, phone: true },
      },
      coupon: {
        select: { code: true },
      },
      communityEligibility: {
        select: {
          id: true,
          partnerName: true,
          isPartner: true,
          isComplimentary: true,
          communityCode: true,
          hostProfile: { select: { communityName: true, displayName: true } },
        },
      },
      items: {
        select: {
          quantity: true,
          ticket: { select: { name: true } },
        },
      },
    } satisfies Prisma.OrderSelect;

    const mapOrder = (order: any) => {
      const buyerName =
        [order.user?.firstName, order.user?.lastName].filter(Boolean).join(' ').trim() ||
        order.user?.email ||
        'Unknown';
      const ticketsByTier = (order.items ?? []).map((item: any) => ({
        tierName: item.ticket?.name ?? 'Ticket',
        quantity: item.quantity,
      }));
      const totalTickets = ticketsByTier.reduce((sum: number, t: any) => sum + t.quantity, 0);
      const communityName = order.communityEligibility
        ? order.communityEligibility.isPartner || !order.communityEligibility.hostProfile
          ? order.communityEligibility.partnerName || 'Partner'
          : order.communityEligibility.hostProfile?.communityName ||
            order.communityEligibility.hostProfile?.displayName ||
            'Unnamed Community'
        : 'Unattributed / direct';

      return {
        id: order.id,
        bookingId: order.bookingId,
        buyerName,
        buyerEmail: order.user?.email ?? '',
        buyerPhone: order.buyerPhone ?? order.user?.phone ?? null,
        communityEligibilityId: order.communityEligibilityId,
        communityName,
        communityCode: order.communityEligibility?.communityCode ?? null,
        ticketsByTier,
        totalTickets,
        couponCode: order.coupon?.code ?? null,
        grossAmount: this.roundMoney(order.subtotal),
        discountAmount: this.roundMoney(order.discountAmount),
        amountPaid: this.roundMoney(order.totalAmount),
        status: order.status,
        createdAt: order.createdAt,
        confirmedAt: order.confirmedAt,
      };
    };

    if (query.format === 'csv') {
      const allOrders = await this.prisma.order.findMany({
        where,
        select,
        orderBy: { createdAt: 'desc' },
      });
      const rows = allOrders.map(mapOrder);
      const header = [
        'Booking ID',
        'Buyer Name',
        'Email',
        'Phone',
        'Community',
        'Community Code',
        'Tickets By Tier',
        'Total Tickets',
        'Coupon Code',
        'Gross Amount',
        'Discount',
        'Amount Paid',
        'Status',
        'Created At',
      ];
      const csvRows = [
        header,
        ...rows.map((r) => [
          r.bookingId,
          r.buyerName,
          r.buyerEmail,
          r.buyerPhone ?? '',
          r.communityName,
          r.communityCode ?? '',
          r.ticketsByTier.map((t: { tierName: string; quantity: number }) => `${t.tierName} x${t.quantity}`).join('; '),
          r.totalTickets,
          r.couponCode ?? '',
          r.grossAmount,
          r.discountAmount,
          r.amountPaid,
          r.status,
          r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
        ]),
      ];
      const csv = csvRows
        .map((line) => line.map((v) => this.escapeCsvCell(v)).join(','))
        .join('\n');

      return {
        format: 'csv' as const,
        filename: `${event.slug || event.id}-orders.csv`,
        csv,
      };
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const [orders, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        select,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.order.count({ where }),
    ]);

    return {
      orders: orders.map(mapOrder),
      total,
      page,
      limit,
    };
  }

  async listAllEvents(query: ListEventsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where: any = {};
    if (query.kind) where.kind = query.kind;
    if (query.status) where.status = query.status;
    if (query.city) where.city = { contains: query.city, mode: 'insensitive' };
    if (query.hostProfileId) where.hostProfileId = query.hostProfileId;
    if (query.categoryId) where.categoryId = query.categoryId;
    if (!query.includeArchived) where.archivedAt = null;

    const [events, total] = await Promise.all([
      this.prisma.event.findMany({
        where,
        select: {
          id: true,
          kind: true,
          slug: true,
          title: true,
          status: true,
          eventType: true,
          eventDate: true,
          city: true,
          isFree: true,
          archivedAt: true,
          submittedAt: true,
          createdAt: true,
          category: { select: { id: true, name: true } },
          hostProfile: {
            select: {
              id: true,
              displayName: true,
              user: { select: { id: true, firstName: true, lastName: true, email: true } },
            },
          },
          _count: { select: { tickets: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.event.count({ where }),
    ]);

    return { events, total, page, limit };
  }

  async getEventDetail(eventId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: {
        tickets: true,
        refundPolicy: true,
        category: { select: { id: true, name: true } },
        hostProfile: {
          select: {
            id: true,
            displayName: true,
            user: { select: { id: true, firstName: true, lastName: true, email: true } },
          },
        },
        media: { orderBy: { order: 'asc' } },
      },
    });

    if (!event) throw new NotFoundException('Event not found');

    const signedMedia = await Promise.all(
      event.media.map(async (m) => ({
        ...m,
        key: m.url,
        url: await this.storageService.getPresignedDownloadUrl(m.url),
      })),
    );
    return { ...event, media: signedMedia };
  }

  async rejectEvent(eventId: string, adminId: string, dto: RejectEventDto) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: {
        hostProfile: {
          include: { user: { select: { id: true, email: true, firstName: true } } },
        },
      },
    });

    if (!event) throw new NotFoundException('Event not found');
    if (event.kind === EventKind.TICKETED_ONLY)
      throw new BadRequestException('Only host events can be rejected through review');
    if (event.status !== 'UNDER_REVIEW')
      throw new BadRequestException('Only events in UNDER_REVIEW status can be rejected');

    // Compare-and-set on status: if the host recalled the event by editing it (now DRAFT) between
    // our read and here, this affects 0 rows and we abort rather than stamping a stale rejection.
    const { count } = await this.prisma.event.updateMany({
      where: { id: eventId, status: 'UNDER_REVIEW' },
      data: {
        status: 'DRAFT',
        adminRejectionRemark: dto.remark,
        reviewedBy: adminId,
        reviewedAt: new Date(),
      },
    });
    if (count === 0)
      throw new BadRequestException(
        'Event is no longer under review — it may have been edited and must be resubmitted',
      );

    const hostUser = event.hostProfile?.user;
    const eventTitle = event.title ?? 'Untitled';

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'EVENT_REJECTED',
      entityType: 'EVENT',
      entityId: eventId,
      metadata: { eventTitle, remark: dto.remark },
    });

    if (hostUser) {
      void this.mailQueue.add('event-rejected', {
        to: hostUser.email,
        hostName: hostUser.firstName,
        eventTitle,
        remark: dto.remark,
      }).catch((err) => this.logger.error('Failed to queue event-rejected mail', err));
      void this.notificationsService.create(
        hostUser.id,
        'event_rejected',
        'Event Not Approved',
        `Your event "${eventTitle}" was not approved. Remark: ${dto.remark}`,
      ).catch((err) => this.logger.error('Failed to create event_rejected notification', err));
    }

    return { message: 'Event rejected successfully' };
  }

  // ── Event revisions (edits to already-published events) ────────────────────

  async listPendingRevisions(page: number, limit: number) {
    const where = { status: 'PENDING' as const, event: { kind: EventKind.HOST_EVENT } };

    const [revisions, total] = await Promise.all([
      this.prisma.eventRevision.findMany({
        where,
        select: {
          id: true,
          eventId: true,
          touchesVenue: true,
          submittedBy: true,
          createdAt: true,
          updatedAt: true,
          event: {
            select: {
              id: true,
              title: true,
              city: true,
              status: true,
              eventDate: true,
              hostProfile: {
                select: {
                  id: true,
                  displayName: true,
                  user: { select: { id: true, firstName: true, lastName: true, email: true } },
                },
              },
            },
          },
        },
        // Venue-touching edits first, then oldest submission first (FIFO) — a last-minute venue
        // change should surface at the top of the review queue.
        orderBy: [{ touchesVenue: 'desc' }, { createdAt: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.eventRevision.count({ where }),
    ]);

    return { revisions, total, page, limit };
  }

  async getRevisionForReview(eventId: string) {
    const revision = await this.prisma.eventRevision.findFirst({
      where: { eventId, status: 'PENDING' },
      orderBy: { createdAt: 'desc' },
    });
    if (!revision) throw new NotFoundException('No pending revision for this event');

    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: {
        media: { orderBy: { order: 'asc' } },
        category: { select: { id: true, name: true } },
        hostProfile: {
          select: {
            id: true,
            displayName: true,
            user: { select: { id: true, firstName: true, lastName: true, email: true } },
          },
        },
      },
    });
    if (!event) throw new NotFoundException('Event not found');

    const changes = revision.changes as unknown as EventChanges;

    // Current value of only the fields the revision touches, for a side-by-side review UI.
    const current: Record<string, unknown> = {};
    for (const key of Object.keys(changes)) {
      if (key === 'media') continue;
      current[key] = (event as unknown as Record<string, unknown>)[key];
    }

    const [currentMedia, proposedMedia] = await Promise.all([
      Promise.all(
        // Include the raw `key` so the diff view and any re-edit have the current items' keys.
        event.media.map(async (m) => ({ ...m, key: m.url, url: await this.storageService.getPresignedDownloadUrl(m.url) })),
      ),
      changes.media
        ? Promise.all(
          changes.media.map(async (m) => ({ ...m, url: await this.storageService.getPresignedDownloadUrl(m.key) })),
        )
        : Promise.resolve(undefined),
    ]);

    return {
      eventId,
      status: event.status,
      touchesVenue: revision.touchesVenue,
      hostProfile: event.hostProfile,
      current: { ...current, media: currentMedia },
      proposed: { ...changes, ...(proposedMedia ? { media: proposedMedia } : {}) },
      revision: {
        id: revision.id,
        status: revision.status,
        submittedBy: revision.submittedBy,
        createdAt: revision.createdAt,
        updatedAt: revision.updatedAt,
      },
    };
  }

  async approveRevision(eventId: string, adminId: string) {
    const revision = await this.prisma.eventRevision.findFirst({
      where: { eventId, status: 'PENDING' },
      orderBy: { createdAt: 'desc' },
    });
    if (!revision) throw new NotFoundException('No pending revision for this event');

    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: {
        hostProfile: { include: { user: { select: { id: true, email: true, firstName: true } } } },
      },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.status !== 'PUBLISHED')
      throw new BadRequestException('Revisions can only be applied to published events');

    const changes = revision.changes as unknown as EventChanges;
    // Classify against the CURRENT (pre-merge) event so the move is measured from the live venue.
    const materiality: VenueMateriality | null = revision.touchesVenue
      ? classifyVenueChange(event, changes)
      : null;

    await this.prisma.$transaction(async (tx) => {
      await applyEventChanges(tx, eventId, changes);
      await tx.eventRevision.update({
        where: { id: revision.id },
        data: { status: 'APPROVED', reviewedBy: adminId, reviewedAt: new Date() },
      });
    });

    const eventTitle = event.title ?? 'Untitled';

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'EVENT_REVISION_APPROVED',
      entityType: 'EVENT',
      entityId: eventId,
      metadata: { revisionId: revision.id, touchesVenue: revision.touchesVenue, materiality },
    });

    if (event.kind !== EventKind.TICKETED_ONLY && event.hostProfile?.user) {
      void this.notificationsService
        .create(
          event.hostProfile.user.id,
          'event_changes_approved',
          'Your changes are live',
          `Your updates to "${eventTitle}" have been approved and are now live.`,
          { eventId },
        )
        .catch((err) => this.logger.error('Failed to create event_changes_approved notification', err));
    }

    if (revision.touchesVenue && materiality)
      await this.fanOutVenueChangeNotice(eventId, eventTitle, changes, materiality);

    return { message: 'Revision approved and applied' };
  }

  async rejectRevision(eventId: string, adminId: string, dto: RejectEventDto) {
    const revision = await this.prisma.eventRevision.findFirst({
      where: { eventId, status: 'PENDING' },
      orderBy: { createdAt: 'desc' },
    });
    if (!revision) throw new NotFoundException('No pending revision for this event');

    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { kind: true, title: true, hostProfile: { select: { user: { select: { id: true } } } } },
    });
    if (!event) throw new NotFoundException('Event not found');

    await this.prisma.eventRevision.update({
      where: { id: revision.id },
      data: { status: 'REJECTED', adminRemark: dto.remark, reviewedBy: adminId, reviewedAt: new Date() },
    });

    const eventTitle = event.title ?? 'Untitled';

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'EVENT_REVISION_REJECTED',
      entityType: 'EVENT',
      entityId: eventId,
      metadata: { revisionId: revision.id, remark: dto.remark },
    });

    if (event.kind !== EventKind.TICKETED_ONLY && event.hostProfile?.user) {
      void this.notificationsService
        .create(
          event.hostProfile.user.id,
          'event_changes_rejected',
          'Changes not approved',
          `Your updates to "${eventTitle}" were not approved. Remark: ${dto.remark}`,
          { eventId },
        )
        .catch((err) => this.logger.error('Failed to create event_changes_rejected notification', err));
    }

    return { message: 'Revision rejected' };
  }

  /**
   * Notifies confirmed attendees that a published event's venue moved. MINOR moves (same city,
   * ≤1km) get a soft in-app notice only; MAJOR moves (city change or >1km) also get an email so
   * nobody shows up at the old location. No auto-refund — attendees who can't make the new venue
   * use the standard refund policy (or an admin ADMIN_OVERRIDE for genuine hardship).
   */
  private async fanOutVenueChangeNotice(
    eventId: string,
    eventTitle: string,
    changes: EventChanges,
    materiality: VenueMateriality,
  ): Promise<void> {
    const orders = await this.prisma.order.findMany({
      where: { eventId, status: 'CONFIRMED' },
      select: { user: { select: { id: true, email: true, firstName: true } } },
    });

    const newVenue = changes.venueName ?? null;
    const newAddress = changes.fullAddress ?? null;
    const newCity = changes.city ?? null;
    const locationLabel = [newVenue, newAddress, newCity].filter(Boolean).join(', ');

    const seen = new Set<string>();
    for (const { user } of orders) {
      if (!user || seen.has(user.id)) continue;
      seen.add(user.id);

      void this.notificationsService
        .create(
          user.id,
          'event_venue_changed',
          'Venue updated',
          `The venue for "${eventTitle}" has changed${locationLabel ? ` — new location: ${locationLabel}` : ''}. Please check before you head out.`,
          { eventId, materiality },
        )
        .catch((err) => this.logger.error(`Failed to notify attendee ${user.id} of venue change`, err));

      if (materiality === 'MAJOR' && user.email) {
        void this.mailQueue
          .add('event-venue-changed', {
            to: user.email,
            firstName: user.firstName,
            eventTitle,
            venueName: newVenue,
            fullAddress: newAddress,
            city: newCity,
          })
          .catch((err) => this.logger.error('Failed to queue event-venue-changed mail', err));
      }
    }

    this.logger.log(
      `Venue change (${materiality}) on event ${eventId} fanned out to ${seen.size} attendee(s)`,
    );
  }

  async forceCancelEvent(eventId: string, adminId: string, dto: ForceCancelEventDto) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: {
        hostProfile: {
          include: { user: { select: { id: true, email: true, firstName: true } } },
        },
      },
    });

    if (!event) throw new NotFoundException('Event not found');
    if (!['PUBLISHED', 'UNDER_REVIEW'].includes(event.status))
      throw new BadRequestException('Only PUBLISHED or UNDER_REVIEW events can be force-cancelled');

    const pendingOrders = await this.prisma.order.findMany({
      where: { eventId, status: 'PENDING_PAYMENT' },
      select: {
        id: true,
        couponId: true,
        communityEligibilityId: true,
        items: { select: { ticketId: true, quantity: true } },
      },
    });

    await this.prisma.$transaction(async (tx) => {
      await tx.event.update({
        where: { id: eventId },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancellationReason: dto.reason,
        },
      });

      for (const order of pendingOrders) {
        const sortedItems = [...order.items].sort((a, b) => a.ticketId.localeCompare(b.ticketId));
        for (const item of sortedItems) {
          await tx.$executeRaw`
            UPDATE event_tickets
            SET "soldCount" = GREATEST("soldCount" - ${item.quantity}, 0)
            WHERE id = ${item.ticketId}
          `;
        }
        if (order.communityEligibilityId) {
          const totalQty = sortedItems.reduce((sum, item) => sum + item.quantity, 0);
          if (totalQty > 0) {
            await tx.$executeRaw`
              UPDATE community_event_eligibilities
              SET "soldCount" = GREATEST("soldCount" - ${totalQty}, 0),
                  "updatedAt" = NOW()
              WHERE id = ${order.communityEligibilityId}
            `;
          }
          for (const item of sortedItems) {
            await tx.$executeRaw`
              UPDATE community_event_ticket_caps
              SET "soldCount" = GREATEST("soldCount" - ${item.quantity}, 0),
                  "updatedAt" = NOW()
              WHERE "eligibilityId" = ${order.communityEligibilityId}
                AND "ticketId" = ${item.ticketId}
            `;
          }
        }
        if (order.couponId) {
          await tx.$executeRaw`
            UPDATE coupons
            SET "usageCount" = GREATEST("usageCount" - 1, 0)
            WHERE id = ${order.couponId}
          `;
        }
      }

      if (pendingOrders.length > 0) {
        await tx.order.updateMany({
          where: { id: { in: pendingOrders.map((o) => o.id) } },
          data: { status: 'CANCELLED', cancelledAt: new Date(), cancellationReason: 'EVENT_CANCELLED' },
        });
      }
    });

    if (event.status === 'PUBLISHED' && event.kind !== EventKind.TICKETED_ONLY && event.hostProfileId) {
      await this.syncTotalEventsHosted(event.hostProfileId);
    }

    const hostUser = event.hostProfile?.user;
    const eventTitle = event.title ?? 'Untitled';

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'EVENT_CANCELLED',
      entityType: 'EVENT',
      entityId: eventId,
      metadata: { eventTitle, reason: dto.reason, pendingOrdersCancelled: pendingOrders.length },
    });

    if (event.kind !== EventKind.TICKETED_ONLY && hostUser) {
      void this.mailQueue
        .add('event-force-cancelled', {
          to: hostUser.email,
          hostName: hostUser.firstName,
          eventTitle,
          reason: dto.reason,
        })
        .catch((err) => this.logger.error('Failed to queue event-force-cancelled mail', err));
      void this.notificationsService
        .create(
          hostUser.id,
          'event_force_cancelled',
          'Event Cancelled by Admin',
          `Your event "${eventTitle}" has been cancelled by the platform team.`,
        )
        .catch((err) => this.logger.error('Failed to create event_force_cancelled notification', err));
    } else if (event.kind === EventKind.TICKETED_ONLY) {
      void this.notifyTicketedCommunitiesOnCancel(eventId, eventTitle, dto.reason).catch((err) =>
        this.logger.error('Failed to notify communities on ticketed event cancel', err),
      );
    }

    // Fan out refunds for all paid confirmed orders
    void this.fanOutEventCancellationRefunds(eventId, adminId);

    return {
      message: 'Event force-cancelled successfully',
      pendingOrdersCancelled: pendingOrders.length,
    };
  }

  async archiveEvent(eventId: string, adminId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, title: true, status: true, archivedAt: true },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.status !== 'CANCELLED' && event.status !== 'COMPLETED') {
      throw new BadRequestException('Only CANCELLED or COMPLETED events can be archived');
    }
    if (event.archivedAt) return { message: 'Event is already archived' };

    await this.prisma.event.update({
      where: { id: eventId },
      data: { archivedAt: new Date() },
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'EVENT_CANCELLED',
      entityType: 'EVENT',
      entityId: eventId,
      metadata: { subAction: 'EVENT_ARCHIVED', eventTitle: event.title },
    });

    return { message: 'Event archived' };
  }

  async unarchiveEvent(eventId: string, adminId: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, title: true, archivedAt: true },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (!event.archivedAt) return { message: 'Event is not archived' };

    await this.prisma.event.update({
      where: { id: eventId },
      data: { archivedAt: null },
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'EVENT_CANCELLED',
      entityType: 'EVENT',
      entityId: eventId,
      metadata: { subAction: 'EVENT_UNARCHIVED', eventTitle: event.title },
    });

    return { message: 'Event restored from archive' };
  }

  private async syncTotalEventsHosted(hostProfileId: string): Promise<void> {
    const count = await this.prisma.event.count({
      // Count both so the tally stays stable when the completion cron flips PUBLISHED → COMPLETED.
      where: { hostProfileId, status: { in: APPROVED_EVENT_STATUSES } },
    });
    await this.prisma.hostProfile.update({
      where: { id: hostProfileId },
      data: { totalEventsHosted: count },
    });
  }

  private async fanOutEventCancellationRefunds(eventId: string, actorId: string) {
    const confirmedOrders = await this.prisma.order.findMany({
      where: { eventId, status: { in: ['CONFIRMED', 'PARTIALLY_REFUNDED'] } },
      include: {
        items: {
          include: { attendees: { where: { cancelledAt: null }, select: { id: true } } },
        },
      },
    });

    for (const order of confirmedOrders) {
      const items = order.items
        .map((item) => ({
          orderItemId: item.id,
          quantity: item.quantity - item.cancelledCount,
          attendeeIds: (item.attendees ?? []).map((a) => a.id),
        }))
        .filter((i) => i.quantity > 0 && i.attendeeIds.length > 0);

      if (items.length === 0) continue;

      await this.refundsService
        .initiateCancellation(order.id, items, 'ADMIN_OVERRIDE', actorId)
        .catch((err) => this.logger.error(`Failed to initiate refund for order ${order.id}`, err));
    }

    if (confirmedOrders.length > 0)
      this.logger.log(`Initiated refunds for ${confirmedOrders.length} confirmed order(s) on event ${eventId}`);
  }

  private async notifyTicketedCommunitiesOnCancel(
    eventId: string,
    eventTitle: string,
    reason: string,
  ): Promise<void> {
    const eligibilities = await this.prisma.communityEventEligibility.findMany({
      where: { eventId },
      select: {
        hostProfile: {
          select: {
            communityName: true,
            displayName: true,
            user: { select: { email: true, firstName: true } },
          },
        },
      },
    });
    const seen = new Set<string>();
    for (const el of eligibilities) {
      const email = el.hostProfile?.user?.email?.trim().toLowerCase();
      if (!email || seen.has(email)) continue;
      seen.add(email);
      const name =
        el.hostProfile.communityName?.trim() ||
        el.hostProfile.displayName?.trim() ||
        el.hostProfile.user?.firstName ||
        'Community Partner';
      await this.mailQueue
        .add('event-force-cancelled', {
          to: email,
          hostName: name,
          eventTitle,
          reason,
        })
        .catch((err) => this.logger.error(`Failed to queue cancel mail to ${email}`, err));
    }
  }

  // ─── Sponsorship proposal review ───────────────────────────────────────────────

  private static readonly SPONSORSHIP_LIST_SELECT = {
    id: true,
    name: true,
    city: true,
    eventDate: true,
    eventEndDate: true,
    venues: true,
    venueCities: true,
    status: true,
    submittedAt: true,
    createdAt: true,
    updatedAt: true,
    pendingRevision: true,
    isHidden: true,
    hostProfile: {
      select: {
        id: true,
        displayName: true,
        user: { select: { id: true, firstName: true, lastName: true, email: true } },
      },
    },
    spaceProfile: {
      select: {
        id: true,
        businessName: true,
        user: { select: { id: true, firstName: true, lastName: true, email: true } },
      },
    },
    brandProfile: {
      select: {
        id: true,
        brandName: true,
        user: { select: { id: true, firstName: true, lastName: true, email: true } },
      },
    },
  } as const;

  async listPendingSponsorships(page: number, limit: number) {
    const where = { status: 'UNDER_REVIEW' as const };

    const [proposals, total] = await Promise.all([
      this.prisma.sponsorshipProposal.findMany({
        where,
        select: AdminService.SPONSORSHIP_LIST_SELECT,
        orderBy: { submittedAt: 'asc' }, // oldest submission first (FIFO)
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.sponsorshipProposal.count({ where }),
    ]);

    return { proposals, total, page, limit };
  }

  async listAllSponsorships(query: ListSponsorshipsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where: any = {};
    if (query.status) {
      if ((query.status as string) === 'COMPLETED') {
        const startOfToday = new Date();
        startOfToday.setUTCHours(0, 0, 0, 0);
        where.status = SponsorshipStatus.PUBLISHED;
        where.AND = [
          {
            OR: [
              { eventEndDate: { not: null, lt: startOfToday } },
              { eventEndDate: null, eventDate: { lt: startOfToday } },
            ],
          },
        ];
      } else {
        where.status = query.status;
      }
    }
    if (query.city) where.city = { contains: query.city, mode: 'insensitive' };
    if (query.hostProfileId) where.hostProfileId = query.hostProfileId;

    const [proposals, total] = await Promise.all([
      this.prisma.sponsorshipProposal.findMany({
        where,
        select: AdminService.SPONSORSHIP_LIST_SELECT,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.sponsorshipProposal.count({ where }),
    ]);

    return { proposals, total, page, limit };
  }

  async getSponsorshipDetail(id: string) {
    const proposal = await this.prisma.sponsorshipProposal.findUnique({
      where: { id },
      include: {
        hostProfile: {
          select: {
            id: true,
            displayName: true,
            user: { select: { id: true, firstName: true, lastName: true, email: true } },
          },
        },
        spaceProfile: {
          select: {
            id: true,
            businessName: true,
            user: { select: { id: true, firstName: true, lastName: true, email: true } },
          },
        },
        brandProfile: {
          select: {
            id: true,
            brandName: true,
            user: { select: { id: true, firstName: true, lastName: true, email: true } },
          },
        },
        interests: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            createdAt: true,
            brandProfile: {
              select: {
                id: true,
                brandName: true,
                user: { select: { email: true, phone: true } },
              },
            },
          },
        },
      },
    });
    if (!proposal) throw new NotFoundException('Sponsorship proposal not found');

    const [imageUrl, docUrl] = await Promise.all([
      proposal.imageKey ? this.storageService.getPresignedDownloadUrl(proposal.imageKey) : null,
      proposal.docKey
        ? this.storageService.getPresignedDownloadUrl(proposal.docKey, {
          downloadFilename: proposal.docName ?? 'proposal-document',
        })
        : null,
    ]);

    let pendingRevision = proposal.pendingRevision as
      | (Record<string, unknown> & { imageKey?: string; docKey?: string; docName?: string })
      | null;
    if (pendingRevision) {
      // Only sign a URL for keys actually present in the diff — otherwise an unrelated field
      // edit (e.g. just the date) would overwrite the still-valid live image/doc URL with null.
      const [revImageUrl, revDocUrl] = await Promise.all([
        pendingRevision.imageKey ? this.storageService.getPresignedDownloadUrl(pendingRevision.imageKey) : undefined,
        pendingRevision.docKey
          ? this.storageService.getPresignedDownloadUrl(pendingRevision.docKey, {
            downloadFilename: pendingRevision.docName ?? proposal.docName ?? 'proposal-document',
          })
          : undefined,
      ]);
      pendingRevision = {
        ...pendingRevision,
        ...(revImageUrl !== undefined && { imageUrl: revImageUrl }),
        ...(revDocUrl !== undefined && { docUrl: revDocUrl }),
      };
    }

    return { ...proposal, imageUrl, docUrl, pendingRevision };
  }

  // ── Brands interested in sponsorships ("Brands" section for admins) ──

  async listSponsorshipInterests(page: number, limit: number) {
    const [interests, total] = await Promise.all([
      this.prisma.sponsorshipInterest.findMany({
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          createdAt: true,
          brandProfile: {
            select: { id: true, brandName: true, user: { select: { email: true, phone: true } } },
          },
          sponsorshipProposal: {
            select: {
              id: true,
              name: true,
              hostProfile: { select: { displayName: true, user: { select: { firstName: true, lastName: true } } } },
            },
          },
        },
      }),
      this.prisma.sponsorshipInterest.count(),
    ]);

    return { interests, total, page, limit };
  }

  // Admin creates a sponsorship proposal directly, published immediately — no host KYC/approval
  // or review step involved. Attributed to a specific host if `dto.hostProfileId` is given
  // (e.g. creating it on behalf of a real host who asked the team to do it for them),
  // otherwise falls back to the "Meetday Official" system host.
  async createSponsorshipAsAdmin(adminId: string, dto: CreateAdminSponsorshipDto) {
    let hostProfileId: string | null = null;
    let spaceProfileId: string | null = null;
    let brandProfileId: string | null = null;

    if (dto.brandProfileId) {
      const brandProfile = await this.prisma.brandProfile.findUnique({
        where: { id: dto.brandProfileId },
        select: { id: true },
      });
      if (!brandProfile) throw new NotFoundException('Brand profile not found');
      brandProfileId = brandProfile.id;
    } else if (dto.spaceProfileId) {
      const spaceProfile = await this.prisma.spaceProfile.findUnique({
        where: { id: dto.spaceProfileId },
        select: { id: true },
      });
      if (!spaceProfile) throw new NotFoundException('Space profile not found');
      spaceProfileId = spaceProfile.id;
    } else if (dto.hostProfileId) {
      const hostProfile = await this.prisma.hostProfile.findUnique({
        where: { id: dto.hostProfileId },
        select: { id: true },
      });
      if (!hostProfile) throw new NotFoundException('Host profile not found');
      hostProfileId = hostProfile.id;
    } else {
      hostProfileId = await this.storageService.getOrCreateOfficialHostProfileId();
    }

    const proposal = await this.prisma.sponsorshipProposal.create({
      data: {
        hostProfileId,
        spaceProfileId,
        brandProfileId,
        name: dto.name,
        about: dto.about,
        imageKey: dto.imageKey,
        eventDate: new Date(dto.eventDate),
        eventEndDate: new Date(dto.eventEndDate),
        venue: dto.venues[0] ?? '',
        venues: dto.venues,
        city: dto.venueCities[0] ?? '',
        venueCities: dto.venueCities,
        audienceProfile: dto.audienceProfile,
        ageGroup: dto.ageGroup,
        guestCount: dto.guestCount,
        docKey: dto.docKey,
        docName: dto.docName,
        docType: dto.docType,
        docSize: dto.docSize,
        sponsorshipType: dto.sponsorshipType || 'CASH',
        sponsorTiers: (dto.sponsorshipType === 'BARTER' ? [] : dto.sponsorTiers) as unknown as Prisma.InputJsonValue,
        status: 'PUBLISHED',
        submittedAt: new Date(),
        reviewedBy: adminId,
        reviewedAt: new Date(),
      },
      include: {
        hostProfile: {
          select: {
            id: true,
            displayName: true,
            user: { select: { id: true, firstName: true, lastName: true, email: true } },
          },
        },
        spaceProfile: {
          select: {
            id: true,
            businessName: true,
            user: { select: { id: true, firstName: true, lastName: true, email: true } },
          },
        },
        brandProfile: {
          select: {
            id: true,
            brandName: true,
            user: { select: { id: true, firstName: true, lastName: true, email: true } },
          },
        },
      },
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'SPONSORSHIP_PROPOSAL_CREATED_BY_ADMIN',
      entityType: 'SPONSORSHIP_PROPOSAL',
      entityId: proposal.id,
      metadata: { name: proposal.name },
    });

    const [imageUrl, docUrl] = await Promise.all([
      this.storageService.getPresignedDownloadUrl(proposal.imageKey),
      this.storageService.getPresignedDownloadUrl(proposal.docKey),
    ]);

    return { ...proposal, imageUrl, docUrl };
  }

  // Full admin edit of an existing proposal, any status — writes directly (no
  // pendingRevision staging), unlike the host-side edit flow which stages changes for
  // review once a proposal is UNDER_REVIEW or PUBLISHED.
  async updateSponsorshipAsAdmin(id: string, adminId: string, dto: UpdateAdminSponsorshipDto) {
    const existing = await this.prisma.sponsorshipProposal.findUnique({ where: { id }, select: { id: true } });
    if (!existing) throw new NotFoundException('Sponsorship proposal not found');

    if (dto.hostProfileId) {
      const hostProfile = await this.prisma.hostProfile.findUnique({
        where: { id: dto.hostProfileId },
        select: { id: true },
      });
      if (!hostProfile) throw new NotFoundException('Host profile not found');
    }
    if (dto.spaceProfileId) {
      const spaceProfile = await this.prisma.spaceProfile.findUnique({
        where: { id: dto.spaceProfileId },
        select: { id: true },
      });
      if (!spaceProfile) throw new NotFoundException('Space profile not found');
    }
    if (dto.brandProfileId) {
      const brandProfile = await this.prisma.brandProfile.findUnique({
        where: { id: dto.brandProfileId },
        select: { id: true },
      });
      if (!brandProfile) throw new NotFoundException('Brand profile not found');
    }

    const proposal = await this.prisma.sponsorshipProposal.update({
      where: { id },
      data: {
        ...(dto.hostProfileId !== undefined && { hostProfileId: dto.hostProfileId }),
        ...(dto.spaceProfileId !== undefined && { spaceProfileId: dto.spaceProfileId }),
        ...(dto.brandProfileId !== undefined && { brandProfileId: dto.brandProfileId }),
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.about !== undefined && { about: dto.about }),
        ...(dto.imageKey !== undefined && { imageKey: dto.imageKey }),
        ...(dto.eventDate !== undefined && { eventDate: new Date(dto.eventDate) }),
        ...(dto.eventEndDate !== undefined && { eventEndDate: new Date(dto.eventEndDate) }),
        ...(dto.venues !== undefined && { venues: dto.venues, venue: dto.venues[0] ?? '' }),
        ...(dto.venueCities !== undefined && { venueCities: dto.venueCities, city: dto.venueCities[0] ?? '' }),
        ...(dto.audienceProfile !== undefined && { audienceProfile: dto.audienceProfile }),
        ...(dto.ageGroup !== undefined && { ageGroup: dto.ageGroup }),
        ...(dto.guestCount !== undefined && { guestCount: dto.guestCount }),
        ...(dto.docKey !== undefined && { docKey: dto.docKey }),
        ...(dto.docName !== undefined && { docName: dto.docName }),
        ...(dto.docType !== undefined && { docType: dto.docType }),
        ...(dto.docSize !== undefined && { docSize: dto.docSize }),
        ...(dto.sponsorshipType !== undefined && { sponsorshipType: dto.sponsorshipType }),
        ...(dto.sponsorTiers !== undefined && {
          sponsorTiers: (dto.sponsorshipType === 'BARTER' ? [] : dto.sponsorTiers) as unknown as Prisma.InputJsonValue,
        }),
      },
      include: {
        hostProfile: {
          select: {
            id: true,
            displayName: true,
            user: { select: { id: true, firstName: true, lastName: true, email: true } },
          },
        },
        spaceProfile: {
          select: {
            id: true,
            businessName: true,
            user: { select: { id: true, firstName: true, lastName: true, email: true } },
          },
        },
        brandProfile: {
          select: {
            id: true,
            brandName: true,
            user: { select: { id: true, firstName: true, lastName: true, email: true } },
          },
        },
      },
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'SPONSORSHIP_PROPOSAL_EDITED_BY_ADMIN',
      entityType: 'SPONSORSHIP_PROPOSAL',
      entityId: proposal.id,
      metadata: { name: proposal.name },
    });

    const [imageUrl, docUrl] = await Promise.all([
      this.storageService.getPresignedDownloadUrl(proposal.imageKey),
      this.storageService.getPresignedDownloadUrl(proposal.docKey),
    ]);

    return { ...proposal, imageUrl, docUrl };
  }

  // Quick one-click hide/unhide from the sponsorship proposals list — prevents brands from discovering
  // or viewing the proposal in explore/browse, while keeping the proposal intact.
  async setSponsorshipProposalVisibility(id: string, adminId: string, isHidden: boolean) {
    const existing = await this.prisma.sponsorshipProposal.findUnique({ where: { id }, select: { id: true, name: true } });
    if (!existing) throw new NotFoundException('Sponsorship proposal not found');

    await this.prisma.sponsorshipProposal.update({ where: { id }, data: { isHidden } });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'SPONSORSHIP_PROPOSAL_EDITED_BY_ADMIN',
      entityType: 'SPONSORSHIP_PROPOSAL',
      entityId: id,
      metadata: { name: existing.name, isHidden },
    });

    return this.getSponsorshipDetail(id);
  }

  async approveSponsorship(id: string, adminId: string) {
    const proposal = await this.prisma.sponsorshipProposal.findUnique({
      where: { id },
      include: {
        hostProfile: { include: { user: { select: { id: true, email: true, firstName: true } } } },
        spaceProfile: { include: { user: { select: { id: true, email: true, firstName: true } } } },
        brandProfile: { include: { user: { select: { id: true, email: true, firstName: true } } } },
      },
    });
    if (!proposal) throw new NotFoundException('Sponsorship proposal not found');
    if (proposal.status !== 'UNDER_REVIEW')
      throw new BadRequestException('Only proposals in UNDER_REVIEW status can be approved');

    const { count } = await this.prisma.sponsorshipProposal.updateMany({
      where: { id, status: 'UNDER_REVIEW' },
      data: { status: 'PUBLISHED', reviewedBy: adminId, reviewedAt: new Date() },
    });
    if (count === 0)
      throw new BadRequestException('Proposal is no longer under review — it may have just been edited');

    const ownerUser = proposal.hostProfile?.user ?? proposal.spaceProfile?.user ?? proposal.brandProfile?.user;

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'SPONSORSHIP_PROPOSAL_APPROVED',
      entityType: 'SPONSORSHIP_PROPOSAL',
      entityId: id,
      metadata: { name: proposal.name },
    });

    if (ownerUser) {
      void this.notificationsService
        .create(
          ownerUser.id,
          'sponsorship_approved',
          'Sponsorship Proposal Approved',
          `Your proposal "${proposal.name}" has been approved and is now published.`,
          { proposalId: id },
        )
        .catch((err) => this.logger.error('Failed to create sponsorship_approved notification', err));
    }

    return { message: 'Sponsorship proposal approved successfully' };
  }

  async rejectSponsorship(id: string, adminId: string, dto: RejectEventDto) {
    const proposal = await this.prisma.sponsorshipProposal.findUnique({
      where: { id },
      include: {
        hostProfile: { include: { user: { select: { id: true, email: true, firstName: true } } } },
        spaceProfile: { include: { user: { select: { id: true, email: true, firstName: true } } } },
        brandProfile: { include: { user: { select: { id: true, email: true, firstName: true } } } },
      },
    });
    if (!proposal) throw new NotFoundException('Sponsorship proposal not found');
    if (proposal.status !== 'UNDER_REVIEW')
      throw new BadRequestException('Only proposals in UNDER_REVIEW status can be rejected');

    const { count } = await this.prisma.sponsorshipProposal.updateMany({
      where: { id, status: 'UNDER_REVIEW' },
      data: { status: 'REJECTED', adminRejectionRemark: dto.remark, reviewedBy: adminId, reviewedAt: new Date() },
    });
    if (count === 0)
      throw new BadRequestException('Proposal is no longer under review — it may have just been edited');

    const ownerUser = proposal.hostProfile?.user ?? proposal.spaceProfile?.user ?? proposal.brandProfile?.user;

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'SPONSORSHIP_PROPOSAL_REJECTED',
      entityType: 'SPONSORSHIP_PROPOSAL',
      entityId: id,
      metadata: { name: proposal.name, remark: dto.remark },
    });

    if (ownerUser) {
      void this.notificationsService
        .create(
          ownerUser.id,
          'sponsorship_rejected',
          'Sponsorship Proposal Not Approved',
          `Your proposal "${proposal.name}" was not approved. Remark: ${dto.remark}`,
          { proposalId: id },
        )
        .catch((err) => this.logger.error('Failed to create sponsorship_rejected notification', err));
    }

    return { message: 'Sponsorship proposal rejected successfully' };
  }

  // ── Sponsorship proposal revisions (edits to UNDER_REVIEW/PUBLISHED proposals) ──

  async listPendingSponsorshipRevisions(page: number, limit: number) {
    const where = { pendingRevision: { not: Prisma.JsonNull } };

    const [proposals, total] = await Promise.all([
      this.prisma.sponsorshipProposal.findMany({
        where,
        select: AdminService.SPONSORSHIP_LIST_SELECT,
        orderBy: { updatedAt: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.sponsorshipProposal.count({ where }),
    ]);

    return { proposals, total, page, limit };
  }



  async approveSponsorshipRevision(id: string, adminId: string) {
    const proposal = await this.prisma.sponsorshipProposal.findUnique({
      where: { id },
      include: { hostProfile: { include: { user: { select: { id: true, email: true, firstName: true } } } } },
    });
    if (!proposal) throw new NotFoundException('Sponsorship proposal not found');
    if (!proposal.pendingRevision) throw new NotFoundException('No pending revision for this proposal');

    const changes = proposal.pendingRevision as Record<string, any>;

    await this.prisma.sponsorshipProposal.update({
      where: { id },
      data: {
        ...(changes.name !== undefined && { name: changes.name }),
        ...(changes.about !== undefined && { about: changes.about }),
        ...(changes.imageKey !== undefined && { imageKey: changes.imageKey }),
        ...(changes.eventDate !== undefined && { eventDate: new Date(changes.eventDate) }),
        ...(changes.eventEndDate !== undefined && {
          eventEndDate: changes.eventEndDate ? new Date(changes.eventEndDate) : null,
        }),
        ...(changes.venues !== undefined && {
          venues: changes.venues,
          venue: changes.venues[0] ?? '',
        }),
        ...(changes.venueCities !== undefined && {
          venueCities: changes.venueCities,
          city: changes.venueCities[0] ?? '',
        }),
        ...(changes.audienceProfile !== undefined && { audienceProfile: changes.audienceProfile }),
        ...(changes.ageGroup !== undefined && { ageGroup: changes.ageGroup }),
        ...(changes.guestCount !== undefined && { guestCount: changes.guestCount }),
        ...(changes.videoUrl !== undefined && { videoUrl: changes.videoUrl }),
        ...(changes.docKey !== undefined && { docKey: changes.docKey }),
        ...(changes.docName !== undefined && { docName: changes.docName }),
        ...(changes.docType !== undefined && { docType: changes.docType }),
        ...(changes.docSize !== undefined && { docSize: changes.docSize }),
        ...(changes.sponsorshipType !== undefined && { sponsorshipType: changes.sponsorshipType }),
        ...(changes.sponsorTiers !== undefined && { sponsorTiers: changes.sponsorTiers }),
        pendingRevision: Prisma.JsonNull,
        reviewedBy: adminId,
        reviewedAt: new Date(),
      },
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'SPONSORSHIP_PROPOSAL_REVISION_APPROVED',
      entityType: 'SPONSORSHIP_PROPOSAL',
      entityId: id,
    });

    void this.notificationsService
      .create(
        proposal.hostProfile.user.id,
        'sponsorship_changes_approved',
        'Your changes are live',
        `Your updates to "${proposal.name}" have been approved and are now live.`,
        { proposalId: id },
      )
      .catch((err) => this.logger.error('Failed to create sponsorship_changes_approved notification', err));

    return { message: 'Revision approved and applied' };
  }

  async rejectSponsorshipRevision(id: string, adminId: string, dto: RejectEventDto) {
    const proposal = await this.prisma.sponsorshipProposal.findUnique({
      where: { id },
      include: { hostProfile: { include: { user: { select: { id: true } } } } },
    });
    if (!proposal) throw new NotFoundException('Sponsorship proposal not found');
    if (!proposal.pendingRevision) throw new NotFoundException('No pending revision for this proposal');

    await this.prisma.sponsorshipProposal.update({
      where: { id },
      data: { pendingRevision: Prisma.JsonNull, reviewedBy: adminId, reviewedAt: new Date() },
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'SPONSORSHIP_PROPOSAL_REVISION_REJECTED',
      entityType: 'SPONSORSHIP_PROPOSAL',
      entityId: id,
      metadata: { remark: dto.remark },
    });

    void this.notificationsService
      .create(
        proposal.hostProfile.user.id,
        'sponsorship_changes_rejected',
        'Changes not approved',
        `Your updates to "${proposal.name}" were not approved. Remark: ${dto.remark}`,
        { proposalId: id },
      )
      .catch((err) => this.logger.error('Failed to create sponsorship_changes_rejected notification', err));

    return { message: 'Revision rejected' };
  }



  // ─── Host community profile review ─────────────────────────────────────────

  private static readonly COMMUNITY_PROFILE_SELECT = {
    id: true,
    name: true,
    about: true,
    logoKey: true,
    secondaryImageKey: true,
    size: true,
    avgGuestCount: true,
    experiencesPerYear: true,
    audienceAge: true,
    pastEvents: true,
    brandsWorkedWith: true,
    approvalStatus: true,
    adminRejectionRemark: true,
    reviewedAt: true,
    pendingRevision: true,
    isHidden: true,
    createdAt: true,
    updatedAt: true,
    categories: { select: { category: { select: { id: true, name: true } } } },
    hostProfile: {
      select: {
        id: true,
        displayName: true,
        operatingCities: true,
        socialLinks: true,
        kycStatus: true,
        panVerificationStatus: true,
        bankVerificationStatus: true,
        user: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } },
      },
    },
  } as const;

  async listPendingCommunityProfiles(page: number, limit: number) {
    const where = { approvalStatus: 'PENDING' as const };

    const [profiles, total] = await Promise.all([
      this.prisma.hostCommunityProfile.findMany({
        where,
        select: AdminService.COMMUNITY_PROFILE_SELECT,
        orderBy: { updatedAt: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.hostCommunityProfile.count({ where }),
    ]);

    return { profiles: profiles.map((p) => AdminService.flattenCommunityProfileCategories(p)), total, page, limit };
  }

  private static readonly SPACE_COMMUNITY_PROFILE_SELECT = {
    id: true,
    name: true,
    about: true,
    logoKey: true,
    posterKey: true,
    numberOfVenues: true,
    venueCapacity: true,
    communitySize: true,
    experiencesPerYear: true,
    activeLocations: true,
    centreShowcaseImageKeys: true,
    videoLink: true,
    proposalPdfKey: true,
    popupDays: true,
    popupPrice: true,
    brandingDays: true,
    brandingPrice: true,
    pastEvents: true,
    brandsWorkedWith: true,
    approvalStatus: true,
    adminRejectionRemark: true,
    reviewedAt: true,
    pendingRevision: true,
    isHidden: true,
    createdAt: true,
    updatedAt: true,
    categories: { select: { category: { select: { id: true, name: true } } } },
    spaceProfile: {
      select: {
        id: true,
        businessName: true,
        operatingCities: true,
        socialLinks: true,
        user: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } },
      },
    },
  } as const;

  async listPendingSpaceCommunityProfiles(page: number, limit: number) {
    const where = { approvalStatus: 'PENDING' as const };

    const [profiles, total] = await Promise.all([
      this.prisma.spaceCommunityProfile.findMany({
        where,
        select: AdminService.SPACE_COMMUNITY_PROFILE_SELECT,
        orderBy: { updatedAt: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.spaceCommunityProfile.count({ where }),
    ]);

    return { profiles: profiles.map((p) => AdminService.flattenSpaceCommunityProfileCategories(p)), total, page, limit };
  }

  async listAllSpaceCommunityProfiles(query: ListSpaceCommunityProfilesQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where: Prisma.SpaceCommunityProfileWhereInput = {};
    if (query.status) where.approvalStatus = query.status;

    const [profiles, total] = await Promise.all([
      this.prisma.spaceCommunityProfile.findMany({
        where,
        select: AdminService.SPACE_COMMUNITY_PROFILE_SELECT,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.spaceCommunityProfile.count({ where }),
    ]);

    return { profiles: profiles.map((p) => AdminService.flattenSpaceCommunityProfileCategories(p)), total, page, limit };
  }

  // Full KYC details for manual admin review — decrypts PAN and the full bank account number
  // (never shown anywhere else; the rest of the app only ever sees the masked last-4 digits).
  // Every view is audit-logged since this decrypts sensitive PII/financial data on demand.
  async getHostKycDetails(hostProfileId: string, adminId: string) {
    const profile = await this.prisma.hostProfile.findUnique({
      where: { id: hostProfileId },
      select: {
        id: true,
        legalName: true,
        panEncrypted: true,
        gstin: true,
        kycStatus: true,
        panVerificationStatus: true,
        bankVerificationStatus: true,
        kycFailureReason: true,
        kycVerifiedAt: true,
        user: { select: { firstName: true, lastName: true, email: true, phone: true } },
        payoutAccount: {
          select: {
            id: true,
            status: true,
            maskedAccountNumber: true,
            accountNumberEncrypted: true,
            ifscCode: true,
            accountHolderName: true,
            bankName: true,
            verifiedBy: true,
            adminReviewedAt: true,
            rejectionReason: true,
          },
        },
      },
    });
    if (!profile) throw new NotFoundException('Host profile not found');

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'KYC_DETAILS_VIEWED',
      entityType: 'HOST',
      entityId: profile.id,
      metadata: {},
    });

    const { panEncrypted, payoutAccount, ...rest } = profile;
    return {
      ...rest,
      pan: panEncrypted ? this.cryptoService.decrypt(panEncrypted) : null,
      bankDetails: payoutAccount
        ? {
          id: payoutAccount.id,
          status: payoutAccount.status,
          accountHolderName: payoutAccount.accountHolderName,
          bankName: payoutAccount.bankName,
          maskedAccountNumber: payoutAccount.maskedAccountNumber,
          accountNumber: payoutAccount.accountNumberEncrypted
            ? this.cryptoService.decrypt(payoutAccount.accountNumberEncrypted)
            : null,
          ifscCode: payoutAccount.ifscCode,
          verifiedBy: payoutAccount.verifiedBy,
          adminReviewedAt: payoutAccount.adminReviewedAt,
          rejectionReason: payoutAccount.rejectionReason,
        }
        : null,
    };
  }

  // Manually marks a host's KYC (PAN + bank) as verified — replaces the old automated
  // Sandbox/Razorpay penny-drop check with an admin's own review decision.
  async verifyHostKyc(hostProfileId: string, adminId: string) {
    const profile = await this.prisma.hostProfile.findUnique({
      where: { id: hostProfileId },
      select: { id: true, userId: true, payoutAccount: { select: { id: true } }, user: { select: { firstName: true, email: true } } },
    });
    if (!profile) throw new NotFoundException('Host profile not found');
    if (!profile.payoutAccount) throw new BadRequestException('No KYC submission found for this host');

    await this.prisma.$transaction([
      this.prisma.hostProfile.update({
        where: { id: profile.id },
        data: {
          kycStatus: 'VERIFIED',
          panVerificationStatus: 'VERIFIED',
          bankVerificationStatus: 'VERIFIED',
          kycVerifiedAt: new Date(),
          kycFailureReason: null,
        },
      }),
      this.prisma.hostPayoutAccount.update({
        where: { id: profile.payoutAccount.id },
        data: {
          status: 'APPROVED',
          verifiedBy: adminId,
          adminReviewedAt: new Date(),
          rejectionReason: null,
        },
      }),
    ]);

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'KYC_APPROVED',
      entityType: 'HOST',
      entityId: profile.id,
      metadata: {},
    });

    void this.mailQueue.add('kyc-verified', {
      to: profile.user.email,
      hostName: profile.user.firstName,
    }).catch((err) => this.logger.error('Failed to queue kyc-verified mail', err));

    void this.notificationsService.create(
      profile.userId,
      'kyc_verified',
      'KYC Verified',
      'Your KYC (PAN and bank account) has been manually verified by our team.',
    ).catch((err) => this.logger.error('Failed to create kyc_verified notification', err));

    return this.getHostKycDetails(hostProfileId, adminId);
  }

  // Manually rejects a host's KYC submission, with a reason shown to the host so they can
  // correct and resubmit via the normal PAN/bank verification flow.
  async rejectHostKyc(hostProfileId: string, adminId: string, reason: string) {
    const profile = await this.prisma.hostProfile.findUnique({
      where: { id: hostProfileId },
      select: { id: true, userId: true, payoutAccount: { select: { id: true } }, user: { select: { firstName: true, email: true } } },
    });
    if (!profile) throw new NotFoundException('Host profile not found');
    if (!profile.payoutAccount) throw new BadRequestException('No KYC submission found for this host');

    await this.prisma.$transaction([
      this.prisma.hostProfile.update({
        where: { id: profile.id },
        data: {
          kycStatus: 'FAILED',
          panVerificationStatus: 'FAILED',
          bankVerificationStatus: 'FAILED',
          kycFailureReason: reason,
        },
      }),
      this.prisma.hostPayoutAccount.update({
        where: { id: profile.payoutAccount.id },
        data: {
          status: 'REJECTED',
          verifiedBy: adminId,
          adminReviewedAt: new Date(),
          rejectionReason: reason,
        },
      }),
    ]);

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'KYC_REJECTED',
      entityType: 'HOST',
      entityId: profile.id,
      metadata: { reason },
    });

    void this.mailQueue.add('kyc-failed', {
      to: profile.user.email,
      hostName: profile.user.firstName,
      reason,
    }).catch((err) => this.logger.error('Failed to queue kyc-failed mail', err));

    void this.notificationsService.create(
      profile.userId,
      'kyc_failed',
      'KYC Verification Failed',
      `Your KYC was reviewed and rejected. ${reason}`,
    ).catch((err) => this.logger.error('Failed to create kyc_failed notification', err));

    return this.getHostKycDetails(hostProfileId, adminId);
  }

  async listAllCommunityProfiles(query: ListCommunityProfilesQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where: Prisma.HostCommunityProfileWhereInput = {};
    if (query.status) where.approvalStatus = query.status;

    const [profiles, total] = await Promise.all([
      this.prisma.hostCommunityProfile.findMany({
        where,
        select: AdminService.COMMUNITY_PROFILE_SELECT,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.hostCommunityProfile.count({ where }),
    ]);

    return { profiles: profiles.map((p) => AdminService.flattenCommunityProfileCategories(p)), total, page, limit };
  }

  // All signed-up brands, split by profile completeness (name + categories + a social link).
  // Completeness isn't a stored column, so filtering/pagination happens in-memory after
  // computing it — acceptable at brand-signup volumes.
  async listBrands(query: ListBrandsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where: Prisma.BrandProfileWhereInput = {};
    if (query.approvalStatus) where.approvalStatus = query.approvalStatus;
    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { brandName: { contains: q, mode: 'insensitive' } },
        { workEmail: { contains: q, mode: 'insensitive' } },
        { user: { email: { contains: q, mode: 'insensitive' } } },
        { user: { firstName: { contains: q, mode: 'insensitive' } } },
        { user: { lastName: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const profiles = await this.prisma.brandProfile.findMany({
      where,
      select: {
        id: true,
        brandName: true,
        socialLinks: true,
        workEmail: true,
        contactPhone: true,
        logoKey: true,
        companyType: true,
        aboutCompany: true,
        industry: true,
        approvalStatus: true,
        createdAt: true,
        user: { select: { id: true, email: true, phone: true, firstName: true, lastName: true } },
        categories: { select: { category: { select: { id: true, name: true } } } },
      },
      // The review queue (approvalStatus=PENDING) is FIFO — oldest submission first — matching
      // the Hosts/Sponsorships/Community Profile queues; the general brands list is newest-first.
      orderBy: { createdAt: query.approvalStatus === 'PENDING' ? 'asc' : 'desc' },
    });

    const withCompleteness = await Promise.all(
      profiles.map(async ({ categories, socialLinks, logoKey, ...rest }) => {
        const links = (socialLinks ?? {}) as Record<string, string | undefined>;
        const hasSocialLink = Object.values(links).some((v) => !!v);
        const brandCategories = categories.map((c) => c.category);
        const logoUrl = logoKey ? await this.storageService.getPresignedDownloadUrl(logoKey) : null;
        return {
          ...rest,
          socialLinks,
          logoKey,
          logoUrl,
          categories: brandCategories,
          isProfileComplete: !!rest.brandName && brandCategories.length > 0 && hasSocialLink,
        };
      }),
    );

    const filtered = query.profileStatus
      ? withCompleteness.filter((b) =>
        query.profileStatus === BrandProfileStatus.COMPLETE ? b.isProfileComplete : !b.isProfileComplete,
      )
      : withCompleteness;

    const total = filtered.length;
    const brands = filtered.slice((page - 1) * limit, (page - 1) * limit + limit);

    return { brands, total, page, limit };
  }

  // Mass-emails real brand/host accounts — queues one mail job per recipient rather than
  // sending inline so a bad Resend response for one recipient can't block/fail the rest.
  async sendAnnouncement(dto: SendAnnouncementDto, adminId: string) {
    const [brands, hosts] = await Promise.all([
      dto.allBrands || (dto.brandIds && dto.brandIds.length > 0)
        ? this.prisma.brandProfile.findMany({
          where: dto.allBrands ? undefined : { id: { in: dto.brandIds } },
          select: { user: { select: { email: true } } },
        })
        : Promise.resolve([]),
      dto.allCommunity || (dto.hostIds && dto.hostIds.length > 0)
        ? this.prisma.hostProfile.findMany({
          where: dto.allCommunity ? undefined : { id: { in: dto.hostIds } },
          select: { user: { select: { email: true } } },
        })
        : Promise.resolve([]),
    ]);

    const emails = Array.from(
      new Set([...brands.map((b) => b.user.email), ...hosts.map((h) => h.user.email)].filter(Boolean)),
    );
    if (emails.length === 0) throw new BadRequestException('No recipients matched');

    const subject = dto.subject?.trim() || 'An update from Meetday';
    const attachments = dto.attachments ?? [];
    for (const to of emails) {
      void this.mailQueue
        .add('announcement', { to, subject, message: dto.message, attachments })
        .catch((err) => this.logger.error('Failed to queue announcement mail', err));
    }

    const recipientsSummary =
      dto.recipientsSummary?.trim() ||
      [
        dto.allBrands ? 'All Brands' : dto.brandIds?.length ? `${dto.brandIds.length} Brand(s)` : null,
        dto.allCommunity ? 'All Community' : dto.hostIds?.length ? `${dto.hostIds.length} Community` : null,
      ]
        .filter(Boolean)
        .join(', ');

    const record = await this.prisma.adminAnnouncement.create({
      data: {
        subject,
        message: dto.message,
        recipientCount: emails.length,
        recipientsSummary,
        attachments: attachments.length > 0 ? (attachments as unknown as Prisma.InputJsonValue) : undefined,
        sentById: adminId,
      },
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'ADMIN_ANNOUNCEMENT_SENT',
      entityType: 'ANNOUNCEMENT',
      entityId: record.id,
      metadata: { recipientCount: emails.length, subject, allBrands: !!dto.allBrands, allCommunity: !!dto.allCommunity, attachmentCount: attachments.length },
    });

    return { queued: emails.length };
  }

  async listAnnouncements(query: ListAnnouncementsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const [announcements, total] = await Promise.all([
      this.prisma.adminAnnouncement.findMany({
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: { sentBy: { select: { firstName: true, lastName: true, email: true } } },
      }),
      this.prisma.adminAnnouncement.count(),
    ]);

    const resolved = await Promise.all(
      announcements.map(async (ann) => {
        let attachmentsWithUrls = ann.attachments as Array<{ name: string; key: string; size?: number; type: string; url?: string }> | null;
        if (Array.isArray(attachmentsWithUrls)) {
          attachmentsWithUrls = await Promise.all(
            attachmentsWithUrls.map(async (att) => {
              try {
                const url = await this.storageService.getPresignedDownloadUrl(att.key);
                return { ...att, url };
              } catch {
                return att;
              }
            }),
          );
        }
        return {
          ...ann,
          attachments: attachmentsWithUrls,
        };
      }),
    );

    return { announcements: resolved, total, page, limit };
  }

  // ── TriChat: admin observes/participates in every Host ↔ Brand chat thread ─────

  async listSponsorshipChats(query: ListSponsorshipChatsQueryDto) {
    let typeFilter: Prisma.SponsorshipInterestWhereInput = {};
    if (query.type === 'SPONSORSHIP') {
      typeFilter = { sponsorshipProposalId: { not: null } };
    } else if (query.type === 'CAMPAIGN') {
      typeFilter = { campaignId: { not: null } };
    }

    const threads = await this.prisma.sponsorshipInterest.findMany({
      where: {
        ...typeFilter,
        ...(query.status && { chatStatus: query.status }),
      },
      include: {
        sponsorshipProposal: {
          select: {
            id: true,
            name: true,
            hostProfile: {
              select: {
                id: true,
                displayName: true,
                communityProfile: { select: { name: true, logoKey: true } },
              },
            },
            spaceProfile: {
              select: {
                id: true,
                businessName: true,
                communityProfile: { select: { name: true, logoKey: true } },
              },
            },
          },
        },
        campaign: {
          select: {
            id: true,
            name: true,
            brandProfile: { select: { id: true, brandName: true, logoKey: true } },
          },
        },
        hostProfile: {
          select: {
            id: true,
            displayName: true,
            communityProfile: { select: { name: true, logoKey: true } },
          },
        },
        brandProfile: { select: { id: true, brandName: true, logoKey: true } },
        chatMessages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { content: true, mediaKey: true, senderType: true, createdAt: true },
        },
        deal: { select: { id: true, status: true, report: { select: { id: true, status: true } } } },
      },
      orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
    });

    const unreadStats = await Promise.all(
      threads.map(async (t) => {
        const unreadMessages = await this.prisma.sponsorshipChatMessage.findMany({
          where: {
            sponsorshipInterestId: t.id,
            senderType: { not: 'ADMIN' },
            deletedAt: null,
            ...(t.adminLastReadAt && { createdAt: { gt: t.adminLastReadAt } }),
          },
          select: {
            id: true,
            content: true,
            replyTo: { select: { senderType: true } },
          },
        });

        const msgs = unreadMessages || [];
        const hasUnreadMention = msgs.some((msg) => {
          if (msg.replyTo && msg.replyTo.senderType === 'ADMIN') return true;
          if (msg.content) {
            const lower = msg.content.toLowerCase();
            return lower.includes('@meetday') || lower.includes('@admin');
          }
          return false;
        });

        return {
          unreadCount: msgs.length,
          hasUnreadMention,
        };
      }),
    );

    return Promise.all(
      threads.map(async (t, idx) => {
        const isCampaign = Boolean(t.campaignId || t.campaign);
        const itemType: 'SPONSORSHIP' | 'CAMPAIGN' = isCampaign ? 'CAMPAIGN' : 'SPONSORSHIP';

        const brandProfile = t.brandProfile ?? t.campaign?.brandProfile;
        const hostProfile = t.hostProfile ?? t.sponsorshipProposal?.hostProfile;
        const spaceProfile = !isCampaign ? t.sponsorshipProposal?.spaceProfile : null;
        const isSpaceOwned = !!spaceProfile;

        const brandLogoKey = brandProfile?.logoKey ?? null;
        const communityLogoKey = isSpaceOwned
          ? (spaceProfile?.communityProfile?.logoKey ?? null)
          : (hostProfile?.communityProfile?.logoKey ?? null);

        const [brandLogoUrl, communityLogoUrl] = await Promise.all([
          brandLogoKey ? this.storageService.getPresignedDownloadUrl(brandLogoKey) : null,
          communityLogoKey ? this.storageService.getPresignedDownloadUrl(communityLogoKey) : null,
        ]);

        const brandName = brandProfile?.brandName ?? 'Brand';
        const communityName = isSpaceOwned
          ? (spaceProfile?.communityProfile?.name ?? spaceProfile?.businessName ?? 'Community Space')
          : (hostProfile?.communityProfile?.name ?? hostProfile?.displayName ?? 'Community');
        const ownerType: 'HOST' | 'SPACE' = isSpaceOwned ? 'SPACE' : 'HOST';

        const senderRole: 'BRAND' | 'HOST' = isCampaign ? 'HOST' : 'BRAND';
        const senderName = isCampaign ? communityName : brandName;
        const senderLogoUrl = isCampaign ? communityLogoUrl : brandLogoUrl;

        const receiverRole: 'HOST' | 'BRAND' | 'SPACE' = isCampaign ? 'BRAND' : isSpaceOwned ? 'SPACE' : 'HOST';
        const receiverName = isCampaign ? brandName : communityName;
        const receiverLogoUrl = isCampaign ? brandLogoUrl : communityLogoUrl;

        const targetName = isCampaign
          ? (t.campaign?.name ?? 'Campaign')
          : (t.sponsorshipProposal?.name ?? 'Proposal');

        return {
          id: t.id,
          type: itemType,
          proposalId: t.sponsorshipProposal?.id ?? null,
          proposalName: t.sponsorshipProposal?.name ?? null,
          campaignId: t.campaign?.id ?? null,
          campaignName: t.campaign?.name ?? null,
          communityName,
          ownerType,
          brandName,
          senderRole,
          senderName,
          senderLogoUrl,
          receiverRole,
          receiverName,
          receiverLogoUrl,
          targetName,
          chatStatus: t.chatStatus,
          createdAt: t.createdAt,
          chatAcceptedAt: t.chatAcceptedAt,
          lastMessageAt: t.lastMessageAt,
          lastMessagePreview: t.chatMessages[0]
            ? (t.chatMessages[0].content || (t.chatMessages[0].mediaKey ? '📷 Photo' : '')).slice(0, 120)
            : null,
          unreadCount: unreadStats[idx].unreadCount,
          hasUnreadMention: unreadStats[idx].hasUnreadMention,
          brandLogoUrl,
          communityLogoUrl,
          isDealLocked: t.deal?.status === 'APPROVED',
          isDealClosed: t.deal?.status === 'APPROVED' && t.deal?.report?.status === 'APPROVED',
        };
      }),
    );
  }

  // Count of chats a brand has requested that the host hasn't accepted yet (or vice-versa for campaigns)
  // backs the admin sidebar's "Chat Requests" badge.
  async countPendingSponsorshipChats() {
    return this.prisma.sponsorshipInterest.count({
      where: {
        chatStatus: 'REQUESTED',
      },
    });
  }

  // Schedules the fallback "you have unread messages" email check — deduped by jobId so several
  // admin messages to the same recipient within the grace period collapse into one check/email.
  private scheduleUnreadChatEmail(interestId: string, recipientUserId: string) {
    const delayMinutes = this.configService.get<number>('unreadChatEmailDelayMinutes') ?? 10;
    void this.mailQueue
      .add(
        'unread-chat-message-check',
        { interestId, recipientUserId },
        {
          delay: delayMinutes * 60_000,
          jobId: `unread-chat:${interestId}:${recipientUserId}`,
          removeOnComplete: true,
          removeOnFail: true,
        },
      )
      .catch((err) => this.logger.error('Failed to schedule unread-chat-message-check job', err));
  }

  async getSponsorshipChatMessages(interestId: string) {
    const interest = await this.prisma.sponsorshipInterest.findUnique({ where: { id: interestId } });
    if (!interest) throw new NotFoundException('Chat thread not found');

    const messages = await this.prisma.sponsorshipChatMessage.findMany({
      where: { sponsorshipInterestId: interestId },
      orderBy: { createdAt: 'asc' },
      take: 200,
      select: {
        id: true,
        senderType: true,
        senderId: true,
        messageType: true,
        content: true,
        mediaKey: true,
        editedAt: true,
        deletedAt: true,
        createdAt: true,
        replyTo: { select: { id: true, senderType: true, content: true, mediaKey: true, deletedAt: true } },
      },
    });
    // Admin sees the original content even after a host/brand "deletes" it — deletedAt is
    // surfaced so the UI can flag it (e.g. "Deleted by sender"), not hidden like it is for them.
    const withMediaUrls = await Promise.all(
      messages.map(async ({ mediaKey, replyTo, ...m }) => ({
        ...m,
        mediaUrl: mediaKey ? await this.storageService.getPresignedDownloadUrl(mediaKey) : null,
        replyTo: replyTo
          ? { id: replyTo.id, senderType: replyTo.senderType, content: replyTo.deletedAt ? 'This message was deleted' : replyTo.content, hasMedia: !replyTo.deletedAt && !!replyTo.mediaKey }
          : null,
      })),
    );

    // Opening the thread marks everything up to now as read for admins (shared across all
    // admins) — drives the unread badge/count in listSponsorshipChats and the dashboard widget.
    void this.prisma.sponsorshipInterest
      .update({ where: { id: interestId }, data: { adminLastReadAt: new Date() } })
      .catch((err) => this.logger.error('Failed to update admin chat read state', err));

    return { messages: withMediaUrls, chatStatus: interest.chatStatus };
  }

  async sendSponsorshipChatMessage(interestId: string, adminId: string, dto: SendChatMessageDto) {
    const interest = await this.prisma.sponsorshipInterest.findUnique({
      where: { id: interestId },
      include: {
        sponsorshipProposal: { select: { hostProfile: { select: { userId: true } } } },
        campaign: { select: { brandProfile: { select: { userId: true } } } },
        hostProfile: { select: { userId: true } },
        brandProfile: { select: { userId: true } },
      },
    });
    if (!interest) throw new NotFoundException('Chat thread not found');
    if (!dto.content?.trim() && !dto.mediaKey) {
      throw new BadRequestException('Message must have text or an image');
    }

    let replyToRow: { id: string; senderType: string; content: string; mediaKey: string | null; deletedAt: Date | null } | null = null;
    if (dto.replyToId) {
      const original = await this.prisma.sponsorshipChatMessage.findUnique({
        where: { id: dto.replyToId },
        select: { id: true, senderType: true, content: true, mediaKey: true, deletedAt: true, sponsorshipInterestId: true },
      });
      if (!original || original.sponsorshipInterestId !== interestId) {
        throw new BadRequestException('You can only reply to a message in this chat');
      }
      replyToRow = original;
    }

    const message = await this.prisma.sponsorshipChatMessage.create({
      data: {
        sponsorshipInterestId: interestId,
        senderType: 'ADMIN',
        senderId: adminId,
        content: dto.content ?? '',
        mediaKey: dto.mediaKey,
        replyToId: dto.replyToId,
      },
    });
    await this.prisma.sponsorshipInterest.update({ where: { id: interestId }, data: { lastMessageAt: message.createdAt } });

    const hostUserId = interest.hostProfile?.userId ?? interest.sponsorshipProposal?.hostProfile?.userId;
    const brandUserId = interest.brandProfile?.userId ?? interest.campaign?.brandProfile?.userId;
    const recipients = [hostUserId, brandUserId].filter((id): id is string => Boolean(id));

    const preview = dto.content?.trim() ? dto.content.slice(0, 80) : '📷 Sent a photo';
    for (const to of recipients) {
      void this.notificationsService
        .create(to, 'sponsorship_chat_message', 'Meetday', preview, {
          sponsorshipInterestId: interestId,
        })
        .catch((err) => this.logger.error('Failed to notify of admin chat message', err));
      this.scheduleUnreadChatEmail(interestId, to);
    }

    const mediaUrl = dto.mediaKey ? await this.storageService.getPresignedDownloadUrl(dto.mediaKey) : null;
    return {
      ...message,
      mediaUrl,
      replyTo: replyToRow
        ? {
          id: replyToRow.id,
          senderType: replyToRow.senderType,
          content: replyToRow.deletedAt ? 'This message was deleted' : replyToRow.content,
          hasMedia: !replyToRow.deletedAt && !!replyToRow.mediaKey,
        }
        : null,
    };
  }

  async editSponsorshipChatMessage(interestId: string, adminId: string, messageId: string, dto: UpdateChatMessageDto) {
    const message = await this.prisma.sponsorshipChatMessage.findUnique({ where: { id: messageId } });
    if (!message || message.sponsorshipInterestId !== interestId) throw new NotFoundException('Message not found');
    if (message.deletedAt) throw new BadRequestException('Cannot edit a deleted message');

    const updated = await this.prisma.sponsorshipChatMessage.update({
      where: { id: messageId },
      data: { content: dto.content, editedAt: new Date() },
      include: { replyTo: { select: { id: true, senderType: true, content: true, mediaKey: true, deletedAt: true } } },
    });

    const { replyTo, mediaKey, ...rest } = updated;
    const mediaUrl = mediaKey ? await this.storageService.getPresignedDownloadUrl(mediaKey) : null;
    return {
      ...rest,
      mediaUrl,
      replyTo: replyTo
        ? {
          id: replyTo.id,
          senderType: replyTo.senderType,
          content: replyTo.deletedAt ? 'This message was deleted' : replyTo.content,
          hasMedia: !replyTo.deletedAt && !!replyTo.mediaKey,
        }
        : null,
    };
  }

  async deleteSponsorshipChatMessage(interestId: string, adminId: string, messageId: string) {
    const message = await this.prisma.sponsorshipChatMessage.findUnique({ where: { id: messageId } });
    if (!message || message.sponsorshipInterestId !== interestId) throw new NotFoundException('Message not found');
    if (message.deletedAt) return { message: 'Already deleted', deleted: true };

    await this.prisma.sponsorshipChatMessage.update({ where: { id: messageId }, data: { deletedAt: new Date() } });
    return { message: 'Message deleted', deleted: true };
  }

  // ── Community Space chats: admin observes/participates in every Space ↔ Brand/Community thread ──

  async listSpaceChats(query: ListSpaceChatsQueryDto) {
    const threads = await this.prisma.spaceInterest.findMany({
      where: {
        ...(query.status && { chatStatus: query.status }),
      },
      include: {
        spaceCommunityProfile: { select: { id: true, name: true, logoKey: true } },
        brandProfile: { select: { id: true, brandName: true, logoKey: true } },
        hostProfile: { select: { id: true, displayName: true, communityProfile: { select: { name: true, logoKey: true } } } },
        chatMessages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { content: true, mediaKey: true, senderType: true, createdAt: true },
        },
      },
      orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
    });

    const unreadStats = await Promise.all(
      threads.map(async (t) => {
        const unreadMessages = await this.prisma.spaceChatMessage.findMany({
          where: {
            spaceInterestId: t.id,
            senderType: { not: 'ADMIN' },
            deletedAt: null,
            ...(t.adminLastReadAt && { createdAt: { gt: t.adminLastReadAt } }),
          },
          select: {
            id: true,
            content: true,
            replyTo: { select: { senderType: true } },
          },
        });

        const msgs = unreadMessages || [];
        const hasUnreadMention = msgs.some((msg) => {
          if (msg.replyTo && msg.replyTo.senderType === 'ADMIN') return true;
          if (msg.content) {
            const lower = msg.content.toLowerCase();
            return lower.includes('@meetday') || lower.includes('@admin');
          }
          return false;
        });

        return {
          unreadCount: msgs.length,
          hasUnreadMention,
        };
      }),
    );

    return Promise.all(
      threads.map(async (t, idx) => {
        const spaceLogoKey = t.spaceCommunityProfile.logoKey;
        const requesterLogoKey = t.requesterType === 'BRAND' ? (t.brandProfile?.logoKey ?? null) : (t.hostProfile?.communityProfile?.logoKey ?? null);

        const [spaceLogoUrl, requesterLogoUrl] = await Promise.all([
          spaceLogoKey ? this.storageService.getPresignedDownloadUrl(spaceLogoKey).catch(() => null) : null,
          requesterLogoKey ? this.storageService.getPresignedDownloadUrl(requesterLogoKey).catch(() => null) : null,
        ]);

        const requesterName =
          t.requesterType === 'BRAND' ? (t.brandProfile?.brandName ?? 'Brand') : (t.hostProfile?.communityProfile?.name ?? t.hostProfile?.displayName ?? 'Community');

        return {
          id: t.id,
          spaceCommunityProfileId: t.spaceCommunityProfileId,
          spaceName: t.spaceCommunityProfile.name,
          spaceLogoUrl,
          requesterType: t.requesterType,
          requesterName,
          requesterLogoUrl,
          interestType: (t as any).interestType ?? null,
          chatStatus: t.chatStatus,
          createdAt: t.createdAt,
          chatAcceptedAt: t.chatAcceptedAt,
          lastMessageAt: t.lastMessageAt,
          lastMessagePreview: t.chatMessages[0]
            ? (t.chatMessages[0].content || (t.chatMessages[0].mediaKey ? '📷 Photo' : '')).slice(0, 120)
            : null,
          unreadCount: unreadStats[idx].unreadCount,
          hasUnreadMention: unreadStats[idx].hasUnreadMention,
        };
      }),
    );
  }

  // Count of space chats awaiting the space partner's acceptance — backs a sidebar badge.
  async countPendingSpaceChats() {
    return this.prisma.spaceInterest.count({ where: { chatStatus: 'REQUESTED' } });
  }

  async getSpaceChatMessages(interestId: string) {
    const interest = await this.prisma.spaceInterest.findUnique({
      where: { id: interestId },
      include: {
        spaceCommunityProfile: { select: { id: true, name: true, logoKey: true } },
        brandProfile: { select: { id: true, brandName: true, logoKey: true } },
        hostProfile: { select: { id: true, displayName: true, communityProfile: { select: { name: true, logoKey: true } } } },
      },
    });
    if (!interest) throw new NotFoundException('Chat thread not found');

    const messages = await this.prisma.spaceChatMessage.findMany({
      where: { spaceInterestId: interestId },
      orderBy: { createdAt: 'asc' },
      take: 200,
      select: {
        id: true,
        senderType: true,
        senderId: true,
        content: true,
        mediaKey: true,
        messageType: true,
        deletedAt: true,
        createdAt: true,
        replyTo: { select: { id: true, senderType: true, content: true, mediaKey: true, deletedAt: true } },
      },
    });
    // Admin sees the original content even after a participant "deletes" it — deletedAt is
    // surfaced so the UI can flag it, not hidden like it is for them.
    const withMediaUrls = await Promise.all(
      messages.map(async ({ mediaKey, replyTo, ...m }) => ({
        ...m,
        mediaUrl: mediaKey ? await this.storageService.getPresignedDownloadUrl(mediaKey).catch(() => null) : null,
        replyTo: replyTo
          ? { id: replyTo.id, senderType: replyTo.senderType, content: replyTo.deletedAt ? 'This message was deleted' : replyTo.content, hasMedia: !replyTo.deletedAt && !!replyTo.mediaKey }
          : null,
      })),
    );

    const spaceLogoKey = interest.spaceCommunityProfile?.logoKey;
    const requesterLogoKey =
      interest.requesterType === 'BRAND'
        ? (interest.brandProfile?.logoKey ?? null)
        : (interest.hostProfile?.communityProfile?.logoKey ?? null);

    const [spaceLogoUrl, requesterLogoUrl] = await Promise.all([
      spaceLogoKey ? this.storageService.getPresignedDownloadUrl(spaceLogoKey).catch(() => null) : null,
      requesterLogoKey ? this.storageService.getPresignedDownloadUrl(requesterLogoKey).catch(() => null) : null,
    ]);

    const requesterName =
      interest.requesterType === 'BRAND'
        ? (interest.brandProfile?.brandName ?? 'Brand')
        : (interest.hostProfile?.communityProfile?.name ?? interest.hostProfile?.displayName ?? 'Community');

    // Opening the thread marks everything up to now as read for admins (shared across all admins).
    void this.prisma.spaceInterest
      .update({ where: { id: interestId }, data: { adminLastReadAt: new Date() } })
      .catch((err) => this.logger.error('Failed to update admin space chat read state', err));

    return {
      messages: withMediaUrls,
      chatStatus: interest.chatStatus,
      spaceName: interest.spaceCommunityProfile?.name,
      requesterName,
      spaceLogoUrl,
      requesterLogoUrl,
    };
  }

  async sendSpaceChatMessage(interestId: string, adminId: string, dto: SendSpaceChatMessageDto) {
    const interest = await this.prisma.spaceInterest.findUnique({
      where: { id: interestId },
      include: {
        spaceCommunityProfile: { select: { spaceProfile: { select: { userId: true } } } },
        hostProfile: { select: { userId: true } },
        brandProfile: { select: { userId: true } },
      },
    });
    if (!interest) throw new NotFoundException('Chat thread not found');
    if (!dto.content?.trim() && !dto.mediaKey) {
      throw new BadRequestException('Message must have text or an image');
    }

    let replyToRow: { id: string; senderType: string; content: string; mediaKey: string | null; deletedAt: Date | null } | null = null;
    if (dto.replyToId) {
      const original = await this.prisma.spaceChatMessage.findUnique({
        where: { id: dto.replyToId },
        select: { id: true, senderType: true, content: true, mediaKey: true, deletedAt: true, spaceInterestId: true },
      });
      if (!original || original.spaceInterestId !== interestId) {
        throw new BadRequestException('You can only reply to a message in this chat');
      }
      replyToRow = original;
    }

    const message = await this.prisma.spaceChatMessage.create({
      data: {
        spaceInterestId: interestId,
        senderType: 'ADMIN',
        senderId: adminId,
        content: dto.content ?? '',
        mediaKey: dto.mediaKey,
        replyToId: dto.replyToId,
      },
    });
    await this.prisma.spaceInterest.update({ where: { id: interestId }, data: { lastMessageAt: message.createdAt } });

    const spaceUserId = interest.spaceCommunityProfile.spaceProfile.userId;
    const requesterUserId = interest.requesterType === 'BRAND' ? interest.brandProfile?.userId : interest.hostProfile?.userId;
    const recipients = [spaceUserId, requesterUserId].filter((id): id is string => Boolean(id));

    const preview = dto.content?.trim() ? dto.content.slice(0, 80) : '📷 Sent a photo';
    for (const to of recipients) {
      void this.notificationsService
        .create(to, 'space_chat_message', 'Meetday', preview, { spaceInterestId: interestId })
        .catch((err) => this.logger.error('Failed to notify of admin space chat message', err));
    }

    const mediaUrl = dto.mediaKey ? await this.storageService.getPresignedDownloadUrl(dto.mediaKey) : null;
    return {
      ...message,
      mediaUrl,
      replyTo: replyToRow
        ? {
          id: replyToRow.id,
          senderType: replyToRow.senderType,
          content: replyToRow.deletedAt ? 'This message was deleted' : replyToRow.content,
          hasMedia: !replyToRow.deletedAt && !!replyToRow.mediaKey,
        }
        : null,
    };
  }

  async deleteSpaceChatMessage(interestId: string, adminId: string, messageId: string) {
    const message = await this.prisma.spaceChatMessage.findUnique({ where: { id: messageId } });
    if (!message || message.spaceInterestId !== interestId) throw new NotFoundException('Message not found');
    if (message.deletedAt) return { message: 'Already deleted', deleted: true };

    await this.prisma.spaceChatMessage.update({ where: { id: messageId }, data: { deletedAt: new Date() } });
    return { message: 'Message deleted', deleted: true };
  }

  async getSpaceChatDealsArchive(interestId: string) {
    const deals = await this.prisma.spaceDeal.findMany({
      where: {
        spaceInterestId: interestId,
        report: { status: 'APPROVED' },
      },
      include: { report: true },
      orderBy: { createdAt: 'desc' },
    });

    return Promise.all(
      deals.map(async (d) => {
        if (!d.report) return d;
        const proofUrls = await Promise.all(
          (d.report.proofKeys ?? []).filter(Boolean).map(async (key) => {
            try {
              return await this.storageService.getPresignedDownloadUrl(key);
            } catch {
              return '';
            }
          }),
        );
        return { ...d, report: { ...d.report, proofUrls } };
      }),
    );
  }

  async getSpaceChatDeal(interestId: string) {
    const deals = await this.prisma.spaceDeal.findMany({
      where: { spaceInterestId: interestId },
      include: { report: true },
      orderBy: { createdAt: 'desc' },
    });
    const activeDeal = deals.find((d) => d.report?.status !== 'APPROVED') || deals[0] || null;
    if (!activeDeal) return null;
    let report = activeDeal.report;
    if (report) {
      const proofUrls = await Promise.all(
        (report.proofKeys ?? []).filter(Boolean).map(async (key) => {
          try {
            return await this.storageService.getPresignedDownloadUrl(key);
          } catch {
            return '';
          }
        }),
      );
      report = { ...report, proofUrls } as any;
    }
    return { ...activeDeal, report };
  }

  // ── Space Partner ↔ Community partnership chats (admin oversight) ──────────
  // Mirrors the Community Space chats block above — the Space is always the requester and the
  // Host/Community is always the target, so there's no requesterType branching here.

  async listSpaceHostChats(query: ListSpaceHostChatsQueryDto) {
    const threads = await this.prisma.spaceHostInterest.findMany({
      where: {
        ...(query.status && { chatStatus: query.status }),
      },
      include: {
        hostProfile: { select: { id: true, displayName: true, communityProfile: { select: { name: true, logoKey: true } } } },
        spaceProfile: { select: { id: true, businessName: true, communityProfile: { select: { name: true, logoKey: true } } } },
        chatMessages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { content: true, mediaKey: true, senderType: true, createdAt: true },
        },
      },
      orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
    });

    const unreadStats = await Promise.all(
      threads.map(async (t) => {
        const unreadMessages = await this.prisma.spaceHostChatMessage.findMany({
          where: {
            spaceHostInterestId: t.id,
            senderType: { not: 'ADMIN' },
            deletedAt: null,
            ...(t.adminLastReadAt && { createdAt: { gt: t.adminLastReadAt } }),
          },
          select: {
            id: true,
            content: true,
            replyTo: { select: { senderType: true } },
          },
        });

        const msgs = unreadMessages || [];
        const hasUnreadMention = msgs.some((msg) => {
          if (msg.replyTo && msg.replyTo.senderType === 'ADMIN') return true;
          if (msg.content) {
            const lower = msg.content.toLowerCase();
            return lower.includes('@meetday') || lower.includes('@admin');
          }
          return false;
        });

        return { unreadCount: msgs.length, hasUnreadMention };
      }),
    );

    return Promise.all(
      threads.map(async (t, idx) => {
        const communityLogoKey = t.hostProfile.communityProfile?.logoKey ?? null;
        const spaceLogoKey = t.spaceProfile.communityProfile?.logoKey ?? null;

        const [communityLogoUrl, spaceLogoUrl] = await Promise.all([
          communityLogoKey ? this.storageService.getPresignedDownloadUrl(communityLogoKey) : null,
          spaceLogoKey ? this.storageService.getPresignedDownloadUrl(spaceLogoKey) : null,
        ]);

        const communityName = t.hostProfile.communityProfile?.name ?? t.hostProfile.displayName ?? 'Community';
        const spaceName = t.spaceProfile.communityProfile?.name ?? t.spaceProfile.businessName ?? 'Space Partner';

        return {
          id: t.id,
          hostProfileId: t.hostProfileId,
          spaceProfileId: t.spaceProfileId,
          communityName,
          communityLogoUrl,
          spaceName,
          spaceLogoUrl,
          chatStatus: t.chatStatus,
          createdAt: t.createdAt,
          chatAcceptedAt: t.chatAcceptedAt,
          lastMessageAt: t.lastMessageAt,
          lastMessagePreview: t.chatMessages[0]
            ? (t.chatMessages[0].content || (t.chatMessages[0].mediaKey ? '📷 Photo' : '')).slice(0, 120)
            : (t.message ?? null),
          unreadCount: unreadStats[idx].unreadCount,
          hasUnreadMention: unreadStats[idx].hasUnreadMention,
        };
      }),
    );
  }

  // Count of Space<->Community requests awaiting the community's acceptance — backs a sidebar badge.
  async countPendingSpaceHostChats() {
    return this.prisma.spaceHostInterest.count({ where: { chatStatus: 'REQUESTED' } });
  }

  async getSpaceHostChatMessages(interestId: string) {
    const interest = await this.prisma.spaceHostInterest.findUnique({ where: { id: interestId } });
    if (!interest) throw new NotFoundException('Chat thread not found');

    const messages = await this.prisma.spaceHostChatMessage.findMany({
      where: { spaceHostInterestId: interestId },
      orderBy: { createdAt: 'asc' },
      take: 200,
      select: {
        id: true,
        senderType: true,
        senderId: true,
        content: true,
        mediaKey: true,
        messageType: true,
        deletedAt: true,
        createdAt: true,
        replyTo: { select: { id: true, senderType: true, content: true, mediaKey: true, deletedAt: true } },
      },
    });
    const withMediaUrls = await Promise.all(
      messages.map(async ({ mediaKey, replyTo, ...m }) => ({
        ...m,
        mediaUrl: mediaKey ? await this.storageService.getPresignedDownloadUrl(mediaKey) : null,
        replyTo: replyTo
          ? { id: replyTo.id, senderType: replyTo.senderType, content: replyTo.deletedAt ? 'This message was deleted' : replyTo.content, hasMedia: !replyTo.deletedAt && !!replyTo.mediaKey }
          : null,
      })),
    );

    void this.prisma.spaceHostInterest
      .update({ where: { id: interestId }, data: { adminLastReadAt: new Date() } })
      .catch((err) => this.logger.error('Failed to update admin space-host chat read state', err));

    return { messages: withMediaUrls, chatStatus: interest.chatStatus };
  }

  async sendSpaceHostChatMessage(interestId: string, adminId: string, dto: SendSpaceHostChatMessageDto) {
    const interest = await this.prisma.spaceHostInterest.findUnique({
      where: { id: interestId },
      include: {
        hostProfile: { select: { userId: true } },
        spaceProfile: { select: { userId: true } },
      },
    });
    if (!interest) throw new NotFoundException('Chat thread not found');
    if (!dto.content?.trim() && !dto.mediaKey) {
      throw new BadRequestException('Message must have text or an image');
    }

    let replyToRow: { id: string; senderType: string; content: string; mediaKey: string | null; deletedAt: Date | null } | null = null;
    if (dto.replyToId) {
      const original = await this.prisma.spaceHostChatMessage.findUnique({
        where: { id: dto.replyToId },
        select: { id: true, senderType: true, content: true, mediaKey: true, deletedAt: true, spaceHostInterestId: true },
      });
      if (!original || original.spaceHostInterestId !== interestId) {
        throw new BadRequestException('You can only reply to a message in this chat');
      }
      replyToRow = original;
    }

    const message = await this.prisma.spaceHostChatMessage.create({
      data: {
        spaceHostInterestId: interestId,
        senderType: 'ADMIN',
        senderId: adminId,
        content: dto.content ?? '',
        mediaKey: dto.mediaKey,
        replyToId: dto.replyToId,
      },
    });
    await this.prisma.spaceHostInterest.update({ where: { id: interestId }, data: { lastMessageAt: message.createdAt } });

    const recipients = [interest.hostProfile.userId, interest.spaceProfile.userId].filter((id): id is string => Boolean(id));

    const preview = dto.content?.trim() ? dto.content.slice(0, 80) : '📷 Sent a photo';
    for (const to of recipients) {
      void this.notificationsService
        .create(to, 'space_host_chat_message', 'Meetday', preview, { spaceHostInterestId: interestId })
        .catch((err) => this.logger.error('Failed to notify of admin space-host chat message', err));
    }

    const mediaUrl = dto.mediaKey ? await this.storageService.getPresignedDownloadUrl(dto.mediaKey) : null;
    return {
      ...message,
      mediaUrl,
      replyTo: replyToRow
        ? {
          id: replyToRow.id,
          senderType: replyToRow.senderType,
          content: replyToRow.deletedAt ? 'This message was deleted' : replyToRow.content,
          hasMedia: !replyToRow.deletedAt && !!replyToRow.mediaKey,
        }
        : null,
    };
  }

  async deleteSpaceHostChatMessage(interestId: string, adminId: string, messageId: string) {
    const message = await this.prisma.spaceHostChatMessage.findUnique({ where: { id: messageId } });
    if (!message || message.spaceHostInterestId !== interestId) throw new NotFoundException('Message not found');
    if (message.deletedAt) return { message: 'Already deleted', deleted: true };

    await this.prisma.spaceHostChatMessage.update({ where: { id: messageId }, data: { deletedAt: new Date() } });
    return { message: 'Message deleted', deleted: true };
  }

  // ── Community ↔ Community collaboration chats (admin oversight) ───────────

  async listCommunityCollaborationChats(status?: string) {
    const threads = await this.prisma.communityCollaborationInterest.findMany({
      where: status ? { chatStatus: status as any } : undefined,
      include: {
        requesterCommunity: { select: { id: true, name: true, logoKey: true } },
        targetCommunity: { select: { id: true, name: true, logoKey: true } },
        chatMessages: { orderBy: { createdAt: 'desc' }, take: 1, select: { content: true, mediaKey: true } },
      },
      orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
    });

    return Promise.all(threads.map(async (thread) => {
      const unreadCount = await this.prisma.communityCollaborationMessage.count({
        where: {
          communityCollaborationId: thread.id,
          senderType: { not: 'ADMIN' },
          deletedAt: null,
          ...(thread.adminLastReadAt ? { createdAt: { gt: thread.adminLastReadAt } } : {}),
        },
      });
      const [requesterLogoUrl, targetLogoUrl] = await Promise.all([
        thread.requesterCommunity.logoKey ? this.storageService.getPresignedDownloadUrl(thread.requesterCommunity.logoKey).catch(() => null) : null,
        thread.targetCommunity.logoKey ? this.storageService.getPresignedDownloadUrl(thread.targetCommunity.logoKey).catch(() => null) : null,
      ]);
      const lastMessage = thread.chatMessages[0];
      return {
        id: thread.id,
        requesterCommunityId: thread.requesterCommunityId,
        targetCommunityId: thread.targetCommunityId,
        requesterCommunityName: thread.requesterCommunity.name,
        targetCommunityName: thread.targetCommunity.name,
        requesterLogoUrl,
        targetLogoUrl,
        chatStatus: thread.chatStatus,
        createdAt: thread.createdAt,
        lastMessageAt: thread.lastMessageAt ?? thread.createdAt,
        lastMessagePreview: lastMessage ? (lastMessage.content || (lastMessage.mediaKey ? 'Attachment' : '')) : thread.message,
        unreadCount,
      };
    }));
  }

  async getCommunityCollaborationChatMessages(interestId: string) {
    const interest = await this.prisma.communityCollaborationInterest.findUnique({ where: { id: interestId } });
    if (!interest) throw new NotFoundException('Chat thread not found');
    const messages = await this.prisma.communityCollaborationMessage.findMany({
      where: { communityCollaborationId: interestId },
      orderBy: { createdAt: 'asc' },
      take: 200,
      select: { id: true, senderType: true, senderId: true, content: true, mediaKey: true, messageType: true, deletedAt: true, createdAt: true, replyTo: { select: { id: true, senderType: true, content: true, mediaKey: true, deletedAt: true } } },
    });
    await this.prisma.communityCollaborationInterest.update({ where: { id: interestId }, data: { adminLastReadAt: new Date() } });
    return {
      chatStatus: interest.chatStatus,
      messages: await Promise.all(messages.map(async ({ mediaKey, replyTo, ...message }) => ({
        ...message,
        mediaUrl: mediaKey ? await this.storageService.getPresignedDownloadUrl(mediaKey) : null,
        replyTo: replyTo ? { id: replyTo.id, senderType: replyTo.senderType, content: replyTo.deletedAt ? 'This message was deleted' : replyTo.content, hasMedia: !replyTo.deletedAt && !!replyTo.mediaKey } : null,
      }))),
    };
  }

  async sendCommunityCollaborationChatMessage(interestId: string, adminId: string, dto: CreateCollaborationMessageDto) {
    const interest = await this.prisma.communityCollaborationInterest.findUnique({ where: { id: interestId } });
    if (!interest) throw new NotFoundException('Chat thread not found');
    if (!dto.content?.trim() && !dto.mediaKey) throw new BadRequestException('Message must have text or media');
    const message = await this.prisma.communityCollaborationMessage.create({
      data: { communityCollaborationId: interestId, senderType: 'ADMIN', senderId: adminId, content: dto.content ?? '', mediaKey: dto.mediaKey, replyToId: dto.replyToId },
    });
    await this.prisma.communityCollaborationInterest.update({ where: { id: interestId }, data: { lastMessageAt: message.createdAt } });
    return { ...message, mediaUrl: message.mediaKey ? await this.storageService.getPresignedDownloadUrl(message.mediaKey) : null };
  }

  async deleteCommunityCollaborationChatMessage(interestId: string, messageId: string) {
    const message = await this.prisma.communityCollaborationMessage.findUnique({ where: { id: messageId } });
    if (!message || message.communityCollaborationId !== interestId) throw new NotFoundException('Message not found');
    await this.prisma.communityCollaborationMessage.update({ where: { id: messageId }, data: { deletedAt: new Date() } });
    return { message: 'Message deleted', deleted: true };
  }

  // ── Brand ↔ Community collaboration chats (admin oversight) ─────────────

  async listBrandCommunityCollaborationChats(status?: string) {
    const threads = await this.prisma.brandCommunityCollaborationInterest.findMany({
      where: status ? { chatStatus: status as any } : undefined,
      include: {
        requesterBrand: { select: { id: true, brandName: true, logoKey: true } },
        targetCommunity: { select: { id: true, name: true, logoKey: true } },
        chatMessages: { orderBy: { createdAt: 'desc' }, take: 1, select: { content: true, mediaKey: true } },
      },
      orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
    });

    return Promise.all(
      threads.map(async (thread) => {
        const [brandLogoUrl, communityLogoUrl] = await Promise.all([
          thread.requesterBrand.logoKey ? this.storageService.getPresignedDownloadUrl(thread.requesterBrand.logoKey).catch(() => null) : null,
          thread.targetCommunity.logoKey ? this.storageService.getPresignedDownloadUrl(thread.targetCommunity.logoKey).catch(() => null) : null,
        ]);
        const lastMessage = thread.chatMessages[0];
        return {
          id: thread.id,
          requesterBrandId: thread.requesterBrandId,
          targetCommunityId: thread.targetCommunityId,
          brandName: thread.requesterBrand.brandName,
          communityName: thread.targetCommunity.name,
          brandLogoUrl,
          communityLogoUrl,
          interestDomain: thread.interestDomain || 'SPONSORSHIP',
          chatStatus: thread.chatStatus,
          createdAt: thread.createdAt,
          chatAcceptedAt: thread.chatAcceptedAt,
          lastMessageAt: thread.lastMessageAt ?? thread.createdAt,
          lastMessagePreview: lastMessage ? (lastMessage.content || (lastMessage.mediaKey ? 'Attachment' : '')) : null,
          unreadCount: 0,
        };
      }),
    );
  }

  async getBrandCommunityCollaborationChatMessages(interestId: string) {
    const interest = await this.prisma.brandCommunityCollaborationInterest.findUnique({
      where: { id: interestId },
      include: {
        requesterBrand: { select: { id: true, brandName: true, logoKey: true } },
        targetCommunity: { select: { id: true, name: true, logoKey: true } },
      },
    });
    if (!interest) throw new NotFoundException('Chat thread not found');

    const messages = await this.prisma.brandCommunityCollaborationMessage.findMany({
      where: { collaborationId: interestId },
      orderBy: { createdAt: 'asc' },
      take: 200,
      include: { sender: { select: { id: true, firstName: true, lastName: true, avatarUrl: true } } },
    });

    const [brandLogoUrl, communityLogoUrl] = await Promise.all([
      interest.requesterBrand.logoKey ? this.storageService.getPresignedDownloadUrl(interest.requesterBrand.logoKey).catch(() => null) : null,
      interest.targetCommunity.logoKey ? this.storageService.getPresignedDownloadUrl(interest.targetCommunity.logoKey).catch(() => null) : null,
    ]);

    const messagesWithUrls = await Promise.all(
      messages.map(async (m) => ({
        ...m,
        mediaUrl: m.mediaKey ? await this.storageService.getPresignedDownloadUrl(m.mediaKey).catch(() => null) : null,
      })),
    );

    return {
      chatStatus: interest.chatStatus,
      interestDomain: interest.interestDomain || 'SPONSORSHIP',
      brandName: interest.requesterBrand.brandName,
      communityName: interest.targetCommunity.name,
      brandLogoUrl,
      communityLogoUrl,
      messages: messagesWithUrls,
    };
  }

  async sendBrandCommunityCollaborationChatMessage(
    interestId: string,
    adminId: string,
    dto: { content?: string; mediaKey?: string; replyToId?: string },
  ) {
    const interest = await this.prisma.brandCommunityCollaborationInterest.findUnique({
      where: { id: interestId },
      include: {
        requesterBrand: true,
        targetCommunity: true,
      },
    });
    if (!interest) throw new NotFoundException('Chat thread not found');
    if (!dto.content?.trim() && !dto.mediaKey) {
      throw new BadRequestException('Message must have text or media');
    }

    const message = await this.prisma.brandCommunityCollaborationMessage.create({
      data: {
        collaborationId: interestId,
        senderType: 'ADMIN',
        senderId: adminId,
        content: dto.content?.trim() ?? '',
        mediaKey: dto.mediaKey,
        replyToId: dto.replyToId,
      },
      include: { sender: { select: { id: true, firstName: true, lastName: true, avatarUrl: true } } },
    });

    await this.prisma.brandCommunityCollaborationInterest.update({
      where: { id: interestId },
      data: { lastMessageAt: message.createdAt },
    });

    const mediaUrl = dto.mediaKey ? await this.storageService.getPresignedDownloadUrl(dto.mediaKey) : null;
    return { ...message, mediaUrl };
  }

  async deleteBrandCommunityCollaborationChatMessage(interestId: string, messageId: string) {
    const message = await this.prisma.brandCommunityCollaborationMessage.findUnique({ where: { id: messageId } });
    if (!message || message.collaborationId !== interestId) throw new NotFoundException('Message not found');
    await this.prisma.brandCommunityCollaborationMessage.update({
      where: { id: messageId },
      data: { deletedAt: new Date() },
    });
    return { message: 'Message deleted', deleted: true };
  }

  async getBrandCommunityCollaborationDealsArchive(interestId: string) {
    const deals = await this.prisma.brandCommunityCollaborationDeal.findMany({
      where: {
        collaborationInterestId: interestId,
        report: { status: 'APPROVED' },
      },
      include: { report: true },
      orderBy: { createdAt: 'desc' },
    });

    return Promise.all(
      deals.map(async (d) => {
        if (!d.report) return d;
        const proofUrls = await Promise.all(
          (d.report.mediaKeys ?? []).filter(Boolean).map(async (key) => {
            try {
              return await this.storageService.getPresignedDownloadUrl(key);
            } catch {
              return '';
            }
          }),
        );
        return { ...d, report: { ...d.report, proofUrls } };
      }),
    );
  }

  async getBrandCommunityCollaborationDeal(interestId: string) {
    const deals = await this.prisma.brandCommunityCollaborationDeal.findMany({
      where: { collaborationInterestId: interestId },
      include: { report: true },
      orderBy: { createdAt: 'desc' },
    });
    const activeDeal = deals.find((d) => d.report?.status !== 'APPROVED') || deals[0] || null;
    if (!activeDeal) return null;
    let report = activeDeal.report;
    if (report) {
      const proofUrls = await Promise.all(
        (report.mediaKeys ?? []).filter(Boolean).map(async (key) => {
          try {
            return await this.storageService.getPresignedDownloadUrl(key);
          } catch {
            return '';
          }
        }),
      );
      report = { ...report, proofUrls } as any;
    }
    return { ...activeDeal, report };
  }

  // ── Community Space Deals: admin oversight of negotiated & locked space deals ──

  async listSpaceDeals(status?: 'PENDING_APPROVAL' | 'CHANGES_REQUESTED' | 'APPROVED') {
    const deals = await this.prisma.spaceDeal.findMany({
      where: { ...(status && { status }) },
      include: {
        spaceInterest: {
          select: {
            id: true,
            requesterType: true,
            spaceCommunityProfile: { select: { id: true, name: true } },
            brandProfile: { select: { id: true, brandName: true } },
            hostProfile: { select: { id: true, displayName: true, communityProfile: { select: { name: true } } } },
          },
        },
      },
      orderBy: [{ approvedAt: 'desc' }, { updatedAt: 'desc' }],
    });

    return deals.map((d) => {
      const requesterName =
        d.spaceInterest.requesterType === 'BRAND'
          ? (d.spaceInterest.brandProfile?.brandName ?? 'Brand')
          : (d.spaceInterest.hostProfile?.communityProfile?.name ?? d.spaceInterest.hostProfile?.displayName ?? 'Community');

      return {
        id: d.id,
        spaceInterestId: d.spaceInterest.id,
        spaceCommunityProfileId: d.spaceInterest.spaceCommunityProfile.id,
        spaceName: d.spaceInterest.spaceCommunityProfile.name,
        requesterType: d.spaceInterest.requesterType,
        requesterName,
        projectName: d.projectName,
        goals: d.goals,
        venue: d.venue,
        time: d.time,
        targetAudience: d.targetAudience,
        startDate: d.startDate,
        endDate: d.endDate,
        sponsorshipAmount: d.sponsorshipAmount,
        barterElements: d.barterElements,
        deliverables: d.deliverables,
        otherTerms: d.otherTerms,
        additionalNotes: d.additionalNotes,
        status: d.status,
        changeRequestNote: d.changeRequestNote,
        approvedAt: d.approvedAt,
        paymentStatus: d.paymentStatus,
        paymentMode: d.paymentMode,
        platformFeeAmount: d.platformFeeAmount,
        transactionFeeAmount: d.transactionFeeAmount,
        taxAmount: d.taxAmount,
        totalAmount: d.totalAmount,
        paymentExpiresAt: d.paymentExpiresAt,
        paidAt: d.paidAt,
        razorpayPaymentId: d.razorpayPaymentId,
        invoicePdfKey: d.invoicePdfKey,
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
      };
    });
  }

  // ── Deal Lock: admin oversight of negotiated & locked sponsorship deals ────────

  async listSponsorshipDeals(status?: 'PENDING_APPROVAL' | 'CHANGES_REQUESTED' | 'APPROVED') {
    const deals = await this.prisma.sponsorshipDeal.findMany({
      where: {
        ...(status && { status }),
        sponsorshipInterest: { sponsorshipProposalId: { not: null } },
      },
      include: {
        sponsorshipInterest: {
          select: {
            id: true,
            sponsorshipProposal: {
              select: { id: true, name: true, hostProfile: { select: { displayName: true, communityProfile: { select: { name: true } } } } },
            },
            brandProfile: { select: { id: true, brandName: true } },
          },
        },
        report: { select: { id: true } },
      },
      orderBy: [{ approvedAt: 'desc' }, { updatedAt: 'desc' }],
    });

    return Promise.all(
      deals.map(async (d) => {
        // Breakdown is only persisted once the brand initiates a Razorpay order — compute it
        // live for display before that, using the current gst_rate config (same as the brand side).
        let breakdown: { platformFeeAmount: Prisma.Decimal | number | null; transactionFeeAmount: Prisma.Decimal | number | null; taxAmount: Prisma.Decimal | number | null; totalAmount: Prisma.Decimal | number | null } = {
          platformFeeAmount: d.platformFeeAmount,
          transactionFeeAmount: d.transactionFeeAmount,
          taxAmount: d.taxAmount,
          totalAmount: d.totalAmount,
        };
        // A breakdown is "persisted" once transactionFeeAmount has been set (order-created, paid,
        // or admin offline override) — platformFeeAmount is intentionally always null so it can't
        // be used as that signal.
        if (d.transactionFeeAmount == null) {
          const gstConfig = await this.prisma.platformConfig.findUnique({ where: { key: 'gst_rate' } });
          const gstRate = gstConfig ? parseFloat(gstConfig.value) : DEFAULT_SPONSORSHIP_GST_RATE;
          breakdown = computeDealPaymentBreakdown(Number(d.sponsorshipAmount), gstRate);
        }

        return {
          id: d.id,
          sponsorshipInterestId: d.sponsorshipInterest.id,
          proposalId: d.sponsorshipInterest.sponsorshipProposal.id,
          proposalName: d.sponsorshipInterest.sponsorshipProposal.name,
          communityName:
            d.sponsorshipInterest.sponsorshipProposal.hostProfile.communityProfile?.name ??
            d.sponsorshipInterest.sponsorshipProposal.hostProfile.displayName ??
            'Community',
          brandName: d.sponsorshipInterest.brandProfile.brandName,
          projectName: d.projectName,
          startDate: d.startDate,
          endDate: d.endDate,
          time: d.time,
          sponsorshipCategory: d.sponsorshipCategory,
          sponsorshipAmount: d.sponsorshipAmount,
          venue: d.venue,
          barterElements: d.barterElements,
          deliverables: d.deliverables,
          otherTerms: d.otherTerms,
          additionalNotes: d.additionalNotes,
          status: d.status,
          version: d.version,
          changeRequestNote: d.changeRequestNote,
          approvedAt: d.approvedAt,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
          hasReport: !!d.report,
          paymentStatus: d.paymentStatus,
          paymentMode: d.paymentMode,
          ...breakdown,
          paymentExpiresAt: d.paymentExpiresAt,
          paidAt: d.paidAt,
          razorpayPaymentId: d.razorpayPaymentId,
          invoicePdfKey: d.invoicePdfKey,
        };
      }),
    );
  }

  // Admin manual override for offline (non-Razorpay) sponsorship deal payments — only allowed
  // while the deal is still UNPAID (covers both the "Pending" and derived "Expired" UI states).
  async markSponsorshipDealPaidOffline(dealId: string, dto: MarkSponsorshipDealPaidOfflineDto) {
    const deal = await this.prisma.sponsorshipDeal.findUnique({ where: { id: dealId } });
    if (!deal) throw new NotFoundException('Deal not found');
    if (deal.status !== 'APPROVED') throw new BadRequestException('The deal must be locked before it can be marked as paid');
    if (deal.paymentStatus === 'PAID') throw new BadRequestException('This deal has already been paid for');

    const gstConfig = await this.prisma.platformConfig.findUnique({ where: { key: 'gst_rate' } });
    const gstRate = gstConfig ? parseFloat(gstConfig.value) : DEFAULT_SPONSORSHIP_GST_RATE;
    const breakdown = computeOfflineDealPaymentBreakdown(Number(deal.sponsorshipAmount), gstRate, dto.transactionFeeAmount ?? 0);

    return this.prisma.sponsorshipDeal.update({
      where: { id: dealId },
      data: {
        paymentStatus: 'PAID',
        paymentMode: 'OFFLINE',
        ...breakdown,
        paidAt: dto.paidAt ? new Date(dto.paidAt) : new Date(),
      },
    });
  }

  async getSponsorshipDeal(interestId: string) {
    const interest = await this.prisma.sponsorshipInterest.findUnique({
      where: { id: interestId },
      include: {
        sponsorshipProposal: {
          select: {
            id: true,
            name: true,
            hostProfile: {
              select: {
                id: true,
                userId: true,
                displayName: true,
                communityProfile: { select: { name: true } },
              },
            },
          },
        },
        campaign: {
          select: {
            id: true,
            name: true,
            brandProfile: { select: { id: true, userId: true, brandName: true } },
          },
        },
        hostProfile: {
          select: {
            id: true,
            userId: true,
            displayName: true,
            communityProfile: { select: { name: true } },
          },
        },
        brandProfile: { select: { id: true, userId: true, brandName: true } },
        deal: {
          include: {
            report: { select: { id: true, status: true, summary: true } },
          },
        },
      },
    });
    if (!interest || !interest.deal) return null;
    const deal = interest.deal;

    let breakdown: { platformFeeAmount: Prisma.Decimal | number | null; transactionFeeAmount: Prisma.Decimal | number | null; taxAmount: Prisma.Decimal | number | null; totalAmount: Prisma.Decimal | number | null } = {
      platformFeeAmount: deal.platformFeeAmount,
      transactionFeeAmount: deal.transactionFeeAmount,
      taxAmount: deal.taxAmount,
      totalAmount: deal.totalAmount,
    };
    if (breakdown.totalAmount === null || breakdown.totalAmount === undefined) {
      try {
        const gstConfig = await this.prisma.platformConfig.findUnique({ where: { key: 'gst_rate' } });
        const gstRate = gstConfig ? parseFloat(gstConfig.value) : DEFAULT_SPONSORSHIP_GST_RATE;
        breakdown = computeDealPaymentBreakdown(Number(deal.sponsorshipAmount), gstRate);
      } catch {
        // fallback
      }
    }

    const hostName =
      interest.hostProfile?.communityProfile?.name ??
      interest.sponsorshipProposal?.hostProfile?.communityProfile?.name ??
      interest.hostProfile?.displayName ??
      interest.sponsorshipProposal?.hostProfile?.displayName ??
      'Community';
    const brandName =
      interest.brandProfile?.brandName ??
      interest.campaign?.brandProfile?.brandName ??
      'Brand';
    const proposalName =
      interest.sponsorshipProposal?.name ??
      interest.campaign?.name ??
      deal.projectName;

    let invoicePdfUrl: string | null = null;
    if (deal.paymentStatus === 'PAID') {
      try {
        invoicePdfUrl = await this.sponsorshipInvoicePdfService.getDownloadUrl(deal.id);
      } catch {
        // fallback
      }
    }

    return {
      ...deal,
      ...breakdown,
      hostName,
      communityName: hostName,
      brandName,
      proposalName,
      invoicePdfUrl,
    };
  }

  async getSponsorshipDealReport(interestId: string) {
    const deal = await this.prisma.sponsorshipDeal.findUnique({ where: { sponsorshipInterestId: interestId } });
    if (!deal) return null;

    const report = await this.prisma.sponsorshipDealReport.findUnique({ where: { sponsorshipDealId: deal.id } });
    if (!report) return null;

    const proofUrls = await Promise.all(
      (report.proofKeys ?? []).filter(Boolean).map(async (key) => {
        try {
          return await this.storageService.getPresignedDownloadUrl(key);
        } catch {
          return '';
        }
      }),
    );
    return { ...report, proofUrls };
  }

  async getSponsorshipDealReportPdfUrl(interestId: string) {
    const url = await this.sponsorshipReportPdfService.getDownloadUrl(interestId);
    return { url };
  }

  async getSponsorshipDealInvoiceUrl(interestId: string) {
    const deal = await this.prisma.sponsorshipDeal.findUnique({ where: { sponsorshipInterestId: interestId } });
    if (!deal || deal.paymentStatus !== 'PAID') throw new NotFoundException('No paid deal found for this chat');
    const url = await this.sponsorshipInvoicePdfService.getDownloadUrl(deal.id);
    return { url };
  }

  // ── "Talk to Meetday" general support chat (separate from TriChat) ──────

  async listMeetdayChats() {
    const threads = await this.prisma.meetdayChatThread.findMany({
      include: {
        user: {
          select: {
            firstName: true,
            lastName: true,
            email: true,
            role: { select: { name: true } },
            hostProfile: { select: { communityProfile: { select: { logoKey: true } } } },
            brandProfile: { select: { logoKey: true } },
            spaceProfile: { select: { businessName: true, communityProfile: { select: { logoKey: true } } } },
          },
        },
        messages: { orderBy: { createdAt: 'desc' }, take: 1, select: { content: true, mediaKey: true, createdAt: true } },
      },
      orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
    });

    const unreadStats = await Promise.all(
      threads.map(async (t) => {
        const unreadMessages = await this.prisma.meetdayChatMessage.findMany({
          where: {
            threadId: t.id,
            senderType: 'USER',
            ...(t.adminLastReadAt && { createdAt: { gt: t.adminLastReadAt } }),
          },
          select: {
            id: true,
            content: true,
            replyTo: { select: { senderType: true } },
          },
        });

        const msgs = unreadMessages || [];
        const hasUnreadMention = msgs.some((msg) => {
          if (msg.replyTo && (msg.replyTo.senderType === 'ADMIN' || msg.replyTo.senderType === 'BOT')) return true;
          if (msg.content) {
            const lower = msg.content.toLowerCase();
            return lower.includes('@meetday') || lower.includes('@admin');
          }
          return false;
        });

        return {
          unreadCount: msgs.length,
          hasUnreadMention,
        };
      }),
    );

    return Promise.all(
      threads.map(async (t, idx) => {
        const logoKey = t.user.brandProfile?.logoKey || t.user.hostProfile?.communityProfile?.logoKey || t.user.spaceProfile?.communityProfile?.logoKey || null;
        return {
          id: t.id,
          userId: t.userId,
          userName: `${t.user.firstName} ${t.user.lastName}`.trim(),
          userEmail: t.user.email,
          userRole: t.user.role?.name ?? null,
          chatContext: t.context,
          createdAt: t.createdAt,
          lastMessageAt: t.lastMessageAt,
          lastMessagePreview: t.messages[0] ? (t.messages[0].content || (t.messages[0].mediaKey ? '📷 Photo' : '')).slice(0, 120) : null,
          unreadCount: unreadStats[idx].unreadCount,
          hasUnreadMention: unreadStats[idx].hasUnreadMention,
          botDormant: t.botDormant,
          userLogoUrl: logoKey ? await this.storageService.getPresignedDownloadUrl(logoKey) : null,
        };
      }),
    );
  }

  async getMeetdayChatMessages(threadId: string) {
    const thread = await this.prisma.meetdayChatThread.findUnique({ where: { id: threadId } });
    if (!thread) throw new NotFoundException('Chat thread not found');

    const messages = await this.prisma.meetdayChatMessage.findMany({
      where: { threadId },
      orderBy: { createdAt: 'asc' },
      take: 200,
      select: {
        id: true,
        senderType: true,
        senderId: true,
        content: true,
        mediaKey: true,
        editedAt: true,
        deletedAt: true,
        createdAt: true,
        replyTo: { select: { id: true, senderType: true, content: true, mediaKey: true, deletedAt: true } },
      },
    });
    // Admin sees the original content even after a user "deletes" it — deletedAt is surfaced so
    // the UI can flag it, not hidden like it is for them.
    const withMediaUrls = await Promise.all(
      messages.map(async ({ mediaKey, replyTo, ...m }) => ({
        ...m,
        mediaUrl: mediaKey ? await this.storageService.getPresignedDownloadUrl(mediaKey) : null,
        replyTo: replyTo
          ? {
            id: replyTo.id,
            senderType: replyTo.senderType,
            content: replyTo.deletedAt ? 'This message was deleted' : replyTo.content,
            hasMedia: !replyTo.deletedAt && !!replyTo.mediaKey,
          }
          : null,
      })),
    );

    void this.prisma.meetdayChatThread
      .update({ where: { id: threadId }, data: { adminLastReadAt: new Date() } })
      .catch((err) => this.logger.error('Failed to update Meetday chat admin read state', err));

    return { messages: withMediaUrls };
  }

  async sendMeetdayChatMessage(threadId: string, adminId: string, dto: SendChatMessageDto) {
    const thread = await this.prisma.meetdayChatThread.findUnique({ where: { id: threadId } });
    if (!thread) throw new NotFoundException('Chat thread not found');
    if (!dto.content?.trim() && !dto.mediaKey) {
      throw new BadRequestException('Message must have text or an image');
    }

    let replyToRow: { id: string; senderType: string; content: string; mediaKey: string | null; deletedAt: Date | null } | null = null;
    if (dto.replyToId) {
      const original = await this.prisma.meetdayChatMessage.findUnique({
        where: { id: dto.replyToId },
        select: { id: true, senderType: true, content: true, mediaKey: true, deletedAt: true, threadId: true },
      });
      if (original && original.threadId === threadId) {
        replyToRow = original;
      }
    }

    const message = await this.prisma.meetdayChatMessage.create({
      data: {
        threadId,
        senderType: 'ADMIN',
        senderId: adminId,
        content: dto.content ?? '',
        mediaKey: dto.mediaKey,
        replyToId: replyToRow?.id,
      },
    });
    await this.prisma.meetdayChatThread.update({
      where: { id: threadId },
      // A human has taken over — stop the bot's auto-replies until this is marked resolved.
      data: { lastMessageAt: message.createdAt, adminLastReadAt: message.createdAt, botDormant: true },
    });

    const preview = dto.content?.trim() ? dto.content.slice(0, 80) : '📷 Sent a photo';
    void this.notificationsService
      .create(thread.userId, 'meetday_chat_message', 'Meetday', preview, { meetdayChatThreadId: threadId })
      .catch((err) => this.logger.error('Failed to notify of Meetday chat message', err));

    const mediaUrl = dto.mediaKey ? await this.storageService.getPresignedDownloadUrl(dto.mediaKey) : null;
    return {
      ...message,
      mediaUrl,
      replyTo: replyToRow
        ? {
          id: replyToRow.id,
          senderType: replyToRow.senderType,
          content: replyToRow.deletedAt ? 'This message was deleted' : replyToRow.content,
          hasMedia: !replyToRow.deletedAt && !!replyToRow.mediaKey,
        }
        : null,
    };
  }

  async editMeetdayChatMessage(threadId: string, adminId: string, messageId: string, dto: UpdateChatMessageDto) {
    const message = await this.prisma.meetdayChatMessage.findUnique({ where: { id: messageId } });
    if (!message || message.threadId !== threadId) throw new NotFoundException('Message not found');
    if (message.deletedAt) throw new BadRequestException('Cannot edit a deleted message');

    const updated = await this.prisma.meetdayChatMessage.update({
      where: { id: messageId },
      data: { content: dto.content, editedAt: new Date() },
      include: { replyTo: { select: { id: true, senderType: true, content: true, mediaKey: true, deletedAt: true } } },
    });

    const { replyTo, mediaKey, ...rest } = updated;
    const mediaUrl = mediaKey ? await this.storageService.getPresignedDownloadUrl(mediaKey) : null;
    return {
      ...rest,
      mediaUrl,
      replyTo: replyTo
        ? {
          id: replyTo.id,
          senderType: replyTo.senderType,
          content: replyTo.deletedAt ? 'This message was deleted' : replyTo.content,
          hasMedia: !replyTo.deletedAt && !!replyTo.mediaKey,
        }
        : null,
    };
  }

  async deleteMeetdayChatMessage(threadId: string, messageId: string) {
    const message = await this.prisma.meetdayChatMessage.findUnique({ where: { id: messageId } });
    if (!message || message.threadId !== threadId) throw new NotFoundException('Message not found');
    if (message.deletedAt) return { message: 'Already deleted', deleted: true };

    await this.prisma.meetdayChatMessage.update({ where: { id: messageId }, data: { deletedAt: new Date() } });
    return { message: 'Message deleted', deleted: true };
  }

  // Looks up (without creating) the existing Meetday support thread for a specific user — used
  // to open a chat window for a Brand/Community picked from the admin's search dropdown before
  // any message has been sent, so an empty state doesn't spuriously create a thread row.
  async getMeetdayChatByUserId(userId: string, context?: string) {
    const chatContext = context === 'SPACE' || context === 'SPACE_PARTNER' ? 'SPACE_PARTNER' : context === 'BRAND' ? 'BRAND' : 'HOST';
    const thread = await this.prisma.meetdayChatThread.findUnique({ where: { userId_context: { userId, context: chatContext as any } } });
    if (!thread) return { threadId: null, messages: [] };
    const { messages } = await this.getMeetdayChatMessages(thread.id);
    return { threadId: thread.id, messages };
  }

  // Admin-initiated conversation: creates the thread (if this user has never messaged support
  // before) on first send, so they immediately appear in the Support Chats list.
  async startMeetdayChatByUser(userId: string, adminId: string, dto: SendChatMessageDto, context?: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) throw new NotFoundException('User not found');

    const chatContext = context === 'SPACE' || context === 'SPACE_PARTNER' ? 'SPACE_PARTNER' : context === 'BRAND' ? 'BRAND' : 'HOST';
    const thread = await this.prisma.meetdayChatThread.upsert({
      where: { userId_context: { userId, context: chatContext as any } },
      create: { userId, context: chatContext as any },
      update: {},
    });
    return this.sendMeetdayChatMessage(thread.id, adminId, dto);
  }

  // Marks a Talk to Meetday thread resolved: posts a system message and resets the bot so it
  // resumes the scripted intake flow the next time the user writes in. No-op (doesn't post a
  // second system message) if the thread is already resolved/not dormant.
  async resolveMeetdayChat(threadId: string) {
    const thread = await this.prisma.meetdayChatThread.findUnique({ where: { id: threadId } });
    if (!thread) throw new NotFoundException('Chat thread not found');
    if (!thread.botDormant) return { alreadyResolved: true };

    const message = await this.prisma.meetdayChatMessage.create({
      data: { threadId, senderType: 'BOT', senderId: null, content: RESOLVED_SYSTEM_MESSAGE },
    });
    await this.prisma.meetdayChatThread.update({
      where: { id: threadId },
      data: { lastMessageAt: message.createdAt, botDormant: false },
    });

    return { ...message, mediaUrl: null };
  }

  // Total threads with an unread user message — backs the admin sidebar's "Meetday Chats" badge.
  async countUnreadMeetdayChats() {
    const threads = await this.prisma.meetdayChatThread.findMany({ select: { id: true, adminLastReadAt: true } });
    const unreadFlags = await Promise.all(
      threads.map((t) =>
        this.prisma.meetdayChatMessage.count({
          where: {
            threadId: t.id,
            senderType: 'USER',
            ...(t.adminLastReadAt && { createdAt: { gt: t.adminLastReadAt } }),
          },
        }),
      ),
    );
    return unreadFlags.filter((count) => count > 0).length;
  }


  async getCommunityProfileDetail(id: string) {
    const profile = await this.prisma.hostCommunityProfile.findUnique({
      where: { id },
      select: AdminService.COMMUNITY_PROFILE_SELECT,
    });
    if (!profile) throw new NotFoundException('Community profile not found');

    let pendingRevision = profile.pendingRevision as
      | (Record<string, unknown> & {
        logoKey?: string;
        secondaryImageKey?: string;
        pastEvents?: { name?: string; description?: string; imageKeys?: string[] }[];
        brandsWorkedWith?: { brandName?: string; logoKey?: string; url?: string }[];
      })
      | null;
    if (pendingRevision) {
      const [revisionLogoUrl, revisionSecondaryImageUrl, revisionPastEvents, revisionBrandsWorkedWith] = await Promise.all([
        pendingRevision.logoKey ? this.storageService.getPresignedDownloadUrl(pendingRevision.logoKey) : undefined,
        pendingRevision.secondaryImageKey
          ? this.storageService.getPresignedDownloadUrl(pendingRevision.secondaryImageKey)
          : undefined,
        this.withPastEventImageUrls(pendingRevision.pastEvents),
        this.withBrandsWorkedWithLogoUrls(pendingRevision.brandsWorkedWith),
      ]);
      pendingRevision = {
        ...pendingRevision,
        logoUrl: revisionLogoUrl,
        secondaryImageUrl: revisionSecondaryImageUrl,
        pastEvents: revisionPastEvents,
        brandsWorkedWith: revisionBrandsWorkedWith,
      };
    }

    return {
      ...AdminService.flattenCommunityProfileCategories(profile),
      logoUrl: await this.storageService.getPresignedDownloadUrl(profile.logoKey),
      secondaryImageUrl: profile.secondaryImageKey ? await this.storageService.getPresignedDownloadUrl(profile.secondaryImageKey) : null,
      pastEvents: await this.withPastEventImageUrls(profile.pastEvents as { name?: string; description?: string; imageKeys?: string[] }[] | null),
      brandsWorkedWith: await this.withBrandsWorkedWithLogoUrls(profile.brandsWorkedWith as { brandName?: string; logoKey?: string; url?: string }[] | null),
      pendingRevision,
    };
  }

  // Admin-only read view of who has access to this community's dashboard (owner + any
  // invited team members) — reuses the same resolution the host/community side uses.
  async getCommunityProfileMembers(id: string) {
    const profile = await this.prisma.hostCommunityProfile.findUnique({
      where: { id },
      select: { hostProfileId: true },
    });
    if (!profile) throw new NotFoundException('Community profile not found');
    const { members } = await this.teamAccessService.listHostTeamMembers(profile.hostProfileId, '');
    return members;
  }

  // Signs each brand-worked-with entry's logo key into a downloadable URL — stored as raw JSON
  // (array of { brandName?, logoKey?, url? }), entirely optional at every level, no maximum count.
  private async withBrandsWorkedWithLogoUrls(
    brandsWorkedWith: { brandName?: string | null; logoKey?: string | null; url?: string | null }[] | null | undefined,
  ) {
    if (!brandsWorkedWith || !Array.isArray(brandsWorkedWith)) return [];
    return Promise.all(
      brandsWorkedWith.map(async (brand) => ({
        brandName: brand?.brandName ?? null,
        logoKey: brand?.logoKey ?? null,
        url: brand?.url ?? null,
        logoUrl: brand?.logoKey ? await this.storageService.getPresignedDownloadUrl(brand.logoKey) : null,
      })),
    );
  }

  // Signs each past event's image keys into downloadable URLs — pastEvents is stored as raw
  // JSON (array of { name?, description?, imageKeys? }), entirely optional at every level.
  private async withPastEventImageUrls(pastEvents: { name?: string; description?: string; imageKeys?: string[] }[] | null | undefined) {
    if (!pastEvents || !Array.isArray(pastEvents)) return [];
    return Promise.all(
      pastEvents.map(async (event) => ({
        name: event?.name ?? null,
        description: event?.description ?? null,
        imageKeys: event?.imageKeys ?? [],
        imageUrls: await Promise.all(
          (event?.imageKeys ?? []).map((key) => this.storageService.getPresignedDownloadUrl(key)),
        ),
      })),
    );
  }

  // Hosts eligible to have a community profile created for them by an admin — i.e. hosts that
  // don't already have one (HostProfile.communityProfile is null).
  async listHostsWithoutCommunityProfile(query: ListEligibleHostsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where: Prisma.HostProfileWhereInput = {
      communityProfile: null,
      ...(query.search && {
        OR: [
          { displayName: { contains: query.search, mode: 'insensitive' } },
          { communityName: { contains: query.search, mode: 'insensitive' } },
          { communityProfile: { name: { contains: query.search, mode: 'insensitive' } } },
          { user: { email: { contains: query.search, mode: 'insensitive' } } },
          { user: { firstName: { contains: query.search, mode: 'insensitive' } } },
          { user: { lastName: { contains: query.search, mode: 'insensitive' } } },
        ],
      }),
    };

    const [hosts, total] = await Promise.all([
      this.prisma.hostProfile.findMany({
        where,
        select: {
          id: true,
          displayName: true,
          operatingCities: true,
          user: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.hostProfile.count({ where }),
    ]);

    return { hosts, total, page, limit };
  }

  // Admin creates a community profile already-approved for a host who doesn't have one yet,
  // bypassing the normal PENDING → review flow. Notifies the host once created.
  async createCommunityProfileAsAdmin(adminId: string, dto: CreateAdminCommunityProfileDto) {
    const hostProfile = await this.prisma.hostProfile.findUnique({
      where: { id: dto.hostProfileId },
      include: { communityProfile: { select: { id: true } }, user: { select: { id: true } } },
    });
    if (!hostProfile) throw new NotFoundException('Host profile not found');
    if (hostProfile.communityProfile) throw new ConflictException('This host already has a community profile');

    // Community-facing profile forms treat operating cities as mandatory — mirror that here so
    // an admin-created profile never ends up with none, which would otherwise only surface later
    // as a confusing validation error when the host themselves tries to edit their profile.
    const hasExistingCities = (hostProfile.operatingCities?.length ?? 0) > 0;
    if (!dto.operatingCities?.length && !hasExistingCities) {
      throw new BadRequestException('At least one operating city is required.');
    }

    const validCategories = await this.prisma.category.findMany({
      where: { id: { in: dto.categoryIds } },
      select: { id: true },
    });
    if (validCategories.length !== dto.categoryIds.length) {
      throw new BadRequestException('One or more category IDs are invalid');
    }

    const communityProfile = await this.prisma.hostCommunityProfile.create({
      data: {
        hostProfileId: hostProfile.id,
        name: dto.name,
        about: dto.about,
        logoKey: dto.logoKey,
        secondaryImageKey: dto.secondaryImageKey,
        size: dto.size,
        avgGuestCount: dto.avgGuestCount,
        experiencesPerYear: dto.experiencesPerYear,
        audienceAge: dto.audienceAge ?? null,
        approvalStatus: 'APPROVED',
        reviewedBy: adminId,
        reviewedAt: new Date(),
        categories: { create: dto.categoryIds.map((categoryId) => ({ categoryId })) },
        pastEvents: dto.pastEvents ? (JSON.parse(JSON.stringify(dto.pastEvents)) as Prisma.InputJsonValue) : Prisma.JsonNull,
        brandsWorkedWith: dto.brandsWorkedWith
          ? (JSON.parse(JSON.stringify(dto.brandsWorkedWith)) as Prisma.InputJsonValue)
          : Prisma.JsonNull,
      },
    });

    // Guards against an empty/all-blank object wiping the host's existing social links.
    const hasSocialLinksUpdate = dto.socialLinks && Object.values(dto.socialLinks).some(Boolean);
    await this.prisma.hostProfile.update({
      where: { id: hostProfile.id },
      data: {
        communityName: dto.name,
        ...(hasSocialLinksUpdate && { socialLinks: JSON.parse(JSON.stringify(dto.socialLinks)) }),
        ...(dto.operatingCities?.length && { operatingCities: dto.operatingCities }),
      },
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'COMMUNITY_PROFILE_APPROVED',
      entityType: 'HOST_COMMUNITY_PROFILE',
      entityId: communityProfile.id,
      metadata: { name: communityProfile.name, createdByAdmin: true },
    });

    void this.notificationsService
      .create(
        hostProfile.user.id,
        'community_profile_approved',
        'Community Profile Activated',
        `Your community profile "${communityProfile.name}" has been activated and is now visible to brands.`,
        { hostCommunityProfileId: communityProfile.id },
      )
      .catch((err) => this.logger.error('Failed to create community_profile_approved notification', err));

    return this.getCommunityProfileDetail(communityProfile.id);
  }

  // Full admin edit of an existing community profile, any approvalStatus — writes directly
  // (no pendingRevision staging), unlike the host-side edit flow which stages changes for
  // review once a profile is already APPROVED.
  async updateCommunityProfileAsAdmin(id: string, adminId: string, dto: UpdateAdminCommunityProfileDto) {
    const existing = await this.prisma.hostCommunityProfile.findUnique({
      where: { id },
      select: { id: true, hostProfileId: true },
    });
    if (!existing) throw new NotFoundException('Community profile not found');

    if (dto.categoryIds) {
      const validCategories = await this.prisma.category.findMany({
        where: { id: { in: dto.categoryIds } },
        select: { id: true },
      });
      if (validCategories.length !== dto.categoryIds.length) {
        throw new BadRequestException('One or more category IDs are invalid');
      }
    }

    await this.prisma.hostCommunityProfile.update({
      where: { id },
      data: {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.about !== undefined && { about: dto.about }),
        ...(dto.logoKey !== undefined && { logoKey: dto.logoKey }),
        ...(dto.secondaryImageKey !== undefined && { secondaryImageKey: dto.secondaryImageKey || null }),
        ...(dto.size !== undefined && { size: dto.size }),
        ...(dto.avgGuestCount !== undefined && { avgGuestCount: dto.avgGuestCount }),
        ...(dto.experiencesPerYear !== undefined && { experiencesPerYear: dto.experiencesPerYear }),
        ...(dto.audienceAge !== undefined && { audienceAge: dto.audienceAge }),
        ...(dto.categoryIds !== undefined && {
          categories: {
            deleteMany: {},
            create: dto.categoryIds.map((categoryId) => ({ categoryId })),
          },
        }),
        ...(dto.pastEvents !== undefined && {
          pastEvents: JSON.parse(JSON.stringify(dto.pastEvents)) as Prisma.InputJsonValue,
        }),
        ...(dto.brandsWorkedWith !== undefined && {
          brandsWorkedWith: JSON.parse(JSON.stringify(dto.brandsWorkedWith)) as Prisma.InputJsonValue,
        }),
        ...(dto.isHidden !== undefined && { isHidden: dto.isHidden }),
      },
    });

    if (dto.name !== undefined) {
      await this.prisma.hostProfile.update({
        where: { id: existing.hostProfileId },
        data: { communityName: dto.name },
      });
    }

    // Guards against an empty/all-blank object wiping the host's existing social links.
    const hasSocialLinksUpdate = dto.socialLinks && Object.values(dto.socialLinks).some(Boolean);
    if (hasSocialLinksUpdate || dto.operatingCities?.length) {
      await this.prisma.hostProfile.update({
        where: { id: existing.hostProfileId },
        data: {
          ...(hasSocialLinksUpdate && { socialLinks: JSON.parse(JSON.stringify(dto.socialLinks)) }),
          ...(dto.operatingCities?.length && { operatingCities: dto.operatingCities }),
        },
      });
    }

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'COMMUNITY_PROFILE_EDITED_BY_ADMIN',
      entityType: 'HOST_COMMUNITY_PROFILE',
      entityId: id,
      metadata: { name: dto.name },
    });

    return this.getCommunityProfileDetail(id);
  }

  // Quick one-click hide/unhide from the community profiles list — doesn't touch the host's own
  // access at all, only whether brands can discover this community and its proposals.
  async setCommunityProfileVisibility(id: string, adminId: string, isHidden: boolean) {
    const existing = await this.prisma.hostCommunityProfile.findUnique({ where: { id }, select: { id: true, name: true } });
    if (!existing) throw new NotFoundException('Community profile not found');

    await this.prisma.hostCommunityProfile.update({ where: { id }, data: { isHidden } });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: isHidden ? 'COMMUNITY_PROFILE_HIDDEN' : 'COMMUNITY_PROFILE_UNHIDDEN',
      entityType: 'HOST_COMMUNITY_PROFILE',
      entityId: id,
      metadata: { name: existing.name },
    });

    return this.getCommunityProfileDetail(id);
  }

  // Prisma returns the categories relation nested as { category: { id, name } }[] — flatten it
  // to { id, name }[] to match what the frontend renders.
  private static flattenCommunityProfileCategories<
    T extends { categories: { category: { id: string; name: string } }[] },
  >(profile: T) {
    return { ...profile, categories: profile.categories.map((c) => c.category) };
  }

  async approveCommunityProfile(id: string, adminId: string) {
    const profile = await this.prisma.hostCommunityProfile.findUnique({
      where: { id },
      include: { hostProfile: { include: { user: { select: { id: true } } } } },
    });
    if (!profile) throw new NotFoundException('Community profile not found');
    if (profile.approvalStatus !== 'PENDING')
      throw new BadRequestException('Only profiles in PENDING status can be approved');

    await this.prisma.$transaction([
      this.prisma.hostCommunityProfile.update({
        where: { id },
        data: { approvalStatus: 'APPROVED', reviewedBy: adminId, reviewedAt: new Date() },
      }),
      this.prisma.hostProfile.update({
        where: { id: profile.hostProfileId },
        data: { communityName: profile.name },
      }),
    ]);

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'COMMUNITY_PROFILE_APPROVED',
      entityType: 'HOST_COMMUNITY_PROFILE',
      entityId: id,
      metadata: { name: profile.name },
    });

    void this.notificationsService
      .create(
        profile.hostProfile.user.id,
        'community_profile_approved',
        'Community Profile Approved',
        `Your community profile "${profile.name}" has been approved and is now visible to brands.`,
        { hostCommunityProfileId: id },
      )
      .catch((err) => this.logger.error('Failed to create community_profile_approved notification', err));

    return { message: 'Community profile approved successfully' };
  }

  async rejectCommunityProfile(id: string, adminId: string, dto: RejectEventDto) {
    const profile = await this.prisma.hostCommunityProfile.findUnique({
      where: { id },
      include: { hostProfile: { include: { user: { select: { id: true } } } } },
    });
    if (!profile) throw new NotFoundException('Community profile not found');
    if (profile.approvalStatus !== 'PENDING')
      throw new BadRequestException('Only profiles in PENDING status can be rejected');

    await this.prisma.hostCommunityProfile.update({
      where: { id },
      data: { approvalStatus: 'REJECTED', adminRejectionRemark: dto.remark, reviewedBy: adminId, reviewedAt: new Date() },
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'COMMUNITY_PROFILE_REJECTED',
      entityType: 'HOST_COMMUNITY_PROFILE',
      entityId: id,
      metadata: { name: profile.name, remark: dto.remark },
    });

    void this.notificationsService
      .create(
        profile.hostProfile.user.id,
        'community_profile_rejected',
        'Community Profile Not Approved',
        `Your community profile "${profile.name}" was not approved. Remark: ${dto.remark}`,
        { hostCommunityProfileId: id },
      )
      .catch((err) => this.logger.error('Failed to create community_profile_rejected notification', err));

    return { message: 'Community profile rejected successfully' };
  }

  // ── Community profile revisions (edits to an already-APPROVED profile) ─────────

  async listPendingCommunityProfileRevisions(page: number, limit: number) {
    const where = { pendingRevision: { not: Prisma.JsonNull } };

    const [profiles, total] = await Promise.all([
      this.prisma.hostCommunityProfile.findMany({
        where,
        select: AdminService.COMMUNITY_PROFILE_SELECT,
        orderBy: { updatedAt: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.hostCommunityProfile.count({ where }),
    ]);

    return { profiles: profiles.map((p) => AdminService.flattenCommunityProfileCategories(p)), total, page, limit };
  }

  async approveCommunityProfileRevision(id: string, adminId: string) {
    const profile = await this.prisma.hostCommunityProfile.findUnique({
      where: { id },
      include: { hostProfile: { include: { user: { select: { id: true } } } } },
    });
    if (!profile) throw new NotFoundException('Community profile not found');
    if (!profile.pendingRevision) throw new NotFoundException('No pending revision for this profile');

    const changes = profile.pendingRevision as Record<string, any>;
    const { categoryIds, ...fieldChanges } = changes;

    await this.prisma.$transaction([
      this.prisma.hostCommunityProfile.update({
        where: { id },
        data: {
          ...(fieldChanges.name !== undefined && { name: fieldChanges.name }),
          ...(fieldChanges.about !== undefined && { about: fieldChanges.about }),
          ...(fieldChanges.logoKey !== undefined && { logoKey: fieldChanges.logoKey }),
          ...(fieldChanges.secondaryImageKey !== undefined && { secondaryImageKey: fieldChanges.secondaryImageKey }),
          ...(fieldChanges.size !== undefined && { size: fieldChanges.size }),
          ...(fieldChanges.avgGuestCount !== undefined && { avgGuestCount: fieldChanges.avgGuestCount }),
          ...(fieldChanges.experiencesPerYear !== undefined && { experiencesPerYear: fieldChanges.experiencesPerYear }),
          ...(fieldChanges.audienceAge !== undefined && { audienceAge: fieldChanges.audienceAge }),
          ...(fieldChanges.pastEvents !== undefined && {
            pastEvents: JSON.parse(JSON.stringify(fieldChanges.pastEvents)) as Prisma.InputJsonValue,
          }),
          ...(fieldChanges.brandsWorkedWith !== undefined && {
            brandsWorkedWith: JSON.parse(JSON.stringify(fieldChanges.brandsWorkedWith)) as Prisma.InputJsonValue,
          }),
          pendingRevision: Prisma.JsonNull,
          reviewedBy: adminId,
          reviewedAt: new Date(),
        },
      }),
      ...(fieldChanges.name !== undefined
        ? [
          this.prisma.hostProfile.update({
            where: { id: profile.hostProfileId },
            data: { communityName: fieldChanges.name },
          }),
        ]
        : []),
      ...(Array.isArray(categoryIds)
        ? [
          this.prisma.hostCommunityProfileCategory.deleteMany({ where: { hostCommunityProfileId: id } }),
          this.prisma.hostCommunityProfileCategory.createMany({
            data: (categoryIds as string[]).map((categoryId) => ({ hostCommunityProfileId: id, categoryId })),
          }),
        ]
        : []),
    ]);

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'COMMUNITY_PROFILE_REVISION_APPROVED',
      entityType: 'HOST_COMMUNITY_PROFILE',
      entityId: id,
    });

    void this.notificationsService
      .create(
        profile.hostProfile.user.id,
        'community_profile_changes_approved',
        'Your changes are live',
        `Your updates to "${profile.name}" have been approved and are now live.`,
        { hostCommunityProfileId: id },
      )
      .catch((err) => this.logger.error('Failed to create community_profile_changes_approved notification', err));

    return { message: 'Revision approved and applied' };
  }

  async rejectCommunityProfileRevision(id: string, adminId: string, dto: RejectEventDto) {
    const profile = await this.prisma.hostCommunityProfile.findUnique({
      where: { id },
      include: { hostProfile: { include: { user: { select: { id: true } } } } },
    });
    if (!profile) throw new NotFoundException('Community profile not found');
    if (!profile.pendingRevision) throw new NotFoundException('No pending revision for this profile');

    await this.prisma.hostCommunityProfile.update({
      where: { id },
      data: { pendingRevision: Prisma.JsonNull, reviewedBy: adminId, reviewedAt: new Date() },
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'COMMUNITY_PROFILE_REVISION_REJECTED',
      entityType: 'HOST_COMMUNITY_PROFILE',
      entityId: id,
      metadata: { remark: dto.remark },
    });

    void this.notificationsService
      .create(
        profile.hostProfile.user.id,
        'community_profile_changes_rejected',
        'Changes not approved',
        `Your updates to "${profile.name}" were not approved. Remark: ${dto.remark}`,
        { hostCommunityProfileId: id },
      )
      .catch((err) => this.logger.error('Failed to create community_profile_changes_rejected notification', err));

    return { message: 'Revision rejected' };
  }

  // ── Community Space profiles (Space Partner listings) ──────────────────────────

  async getSpaceCommunityProfileDetail(id: string) {
    const profile = await this.prisma.spaceCommunityProfile.findUnique({
      where: { id },
      select: AdminService.SPACE_COMMUNITY_PROFILE_SELECT,
    });
    if (!profile) throw new NotFoundException('Community space profile not found');

    let pendingRevision = profile.pendingRevision as
      | (Record<string, unknown> & {
        logoKey?: string;
        posterKey?: string;
        proposalPdfKey?: string;
        pastEvents?: { name?: string; description?: string; imageKeys?: string[] }[];
        brandsWorkedWith?: { brandName?: string; logoKey?: string; url?: string }[];
      })
      | null;
    if (pendingRevision) {
      const [revisionLogoUrl, revisionPosterUrl, revisionProposalPdfUrl, revisionPastEvents, revisionBrandsWorkedWith] = await Promise.all([
        pendingRevision.logoKey ? this.storageService.getPresignedDownloadUrl(pendingRevision.logoKey) : undefined,
        pendingRevision.posterKey ? this.storageService.getPresignedDownloadUrl(pendingRevision.posterKey) : undefined,
        pendingRevision.proposalPdfKey ? this.storageService.getPresignedDownloadUrl(pendingRevision.proposalPdfKey) : undefined,
        this.withPastEventImageUrls(pendingRevision.pastEvents),
        this.withBrandsWorkedWithLogoUrls(pendingRevision.brandsWorkedWith),
      ]);
      pendingRevision = {
        ...pendingRevision,
        logoUrl: revisionLogoUrl,
        posterUrl: revisionPosterUrl,
        proposalPdfUrl: revisionProposalPdfUrl,
        pastEvents: revisionPastEvents,
        brandsWorkedWith: revisionBrandsWorkedWith,
      };
    }

    return {
      ...AdminService.flattenSpaceCommunityProfileCategories(profile),
      logoUrl: await this.storageService.getPresignedDownloadUrl(profile.logoKey),
      posterUrl: profile.posterKey ? await this.storageService.getPresignedDownloadUrl(profile.posterKey) : null,
      proposalPdfUrl: profile.proposalPdfKey ? await this.storageService.getPresignedDownloadUrl(profile.proposalPdfKey) : null,
      centreShowcaseUrls: await Promise.all(
        (profile.centreShowcaseImageKeys ?? []).map((key) => this.storageService.getPresignedDownloadUrl(key)),
      ),
      pastEvents: await this.withPastEventImageUrls(profile.pastEvents as { name?: string; description?: string; imageKeys?: string[] }[] | null),
      brandsWorkedWith: await this.withBrandsWorkedWithLogoUrls(profile.brandsWorkedWith as { brandName?: string; logoKey?: string; url?: string }[] | null),
      pendingRevision,
    };
  }

  // Space partners eligible to have a community space profile created for them by an admin —
  // i.e. space partners that don't already have one (SpaceProfile.communityProfile is null).
  async listSpacePartnersWithoutCommunityProfile(query: ListEligibleSpacePartnersQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where: Prisma.SpaceProfileWhereInput = {
      communityProfile: null,
      ...(query.search && {
        OR: [
          { businessName: { contains: query.search, mode: 'insensitive' } },
          { user: { email: { contains: query.search, mode: 'insensitive' } } },
          { user: { firstName: { contains: query.search, mode: 'insensitive' } } },
          { user: { lastName: { contains: query.search, mode: 'insensitive' } } },
        ],
      }),
    };

    const [spacePartners, total] = await Promise.all([
      this.prisma.spaceProfile.findMany({
        where,
        select: {
          id: true,
          businessName: true,
          operatingCities: true,
          user: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.spaceProfile.count({ where }),
    ]);

    return { spacePartners, total, page, limit };
  }

  // Full paginated directory of Space Partner accounts (signups) — mirrors getHosts()/"Community
  // Reps" exactly, but for Space Partner accounts. SpaceProfile itself has no approvalStatus (no
  // account-level KYC step, unlike HostProfile) — `profileStatus` instead filters by the derived
  // Community Space Profile approval state (or NOT_ACTIVATED if none exists yet).
  async listSpacePartners(query: ListSpacePartnersQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where: Prisma.SpaceProfileWhereInput = {
      ...(query.search && {
        OR: [
          { businessName: { contains: query.search, mode: 'insensitive' } },
          { user: { email: { contains: query.search, mode: 'insensitive' } } },
          { user: { firstName: { contains: query.search, mode: 'insensitive' } } },
          { user: { lastName: { contains: query.search, mode: 'insensitive' } } },
        ],
      }),
      ...(query.city && { operatingCities: { has: query.city } }),
      ...(query.profileStatus &&
        query.profileStatus !== 'ALL' &&
        (query.profileStatus === 'NOT_ACTIVATED'
          ? { communityProfile: null }
          : { communityProfile: { approvalStatus: query.profileStatus } })),
    };

    const [spacePartners, total] = await Promise.all([
      this.prisma.spaceProfile.findMany({
        where,
        select: {
          id: true,
          businessName: true,
          phone: true,
          operatingCities: true,
          createdAt: true,
          user: { select: { id: true, firstName: true, lastName: true, email: true } },
          communityProfile: { select: { approvalStatus: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.spaceProfile.count({ where }),
    ]);

    return {
      spacePartners: spacePartners.map(({ communityProfile, ...rest }) => ({
        ...rest,
        profileStatus: communityProfile?.approvalStatus ?? 'NOT_ACTIVATED',
      })),
      total,
      page,
      limit,
    };
  }

  // All space partner accounts (regardless of community profile status) — backs the "Spaces"
  // tab in the admin Meetday Chats "New Support Chat" picker.
  async listAllSpacePartners(search?: string) {
    const where: Prisma.SpaceProfileWhereInput = {
      ...(search && {
        OR: [
          { businessName: { contains: search, mode: 'insensitive' } },
          { user: { email: { contains: search, mode: 'insensitive' } } },
        ],
      }),
    };

    const spacePartners = await this.prisma.spaceProfile.findMany({
      where,
      select: {
        id: true,
        businessName: true,
        communityProfile: { select: { logoKey: true } },
        user: { select: { id: true, firstName: true, lastName: true, email: true } },
      },
      orderBy: { businessName: 'asc' },
      take: 200,
    });

    return Promise.all(
      spacePartners.map(async (s) => ({
        id: s.id,
        businessName: s.businessName,
        logoUrl: s.communityProfile?.logoKey ? await this.storageService.getPresignedDownloadUrl(s.communityProfile.logoKey) : null,
        user: s.user,
      })),
    );
  }

  // Admin creates a community space profile already-approved for a space partner who doesn't
  // have one yet, bypassing the normal PENDING → review flow. Notifies the partner once created.
  async createSpaceCommunityProfileAsAdmin(adminId: string, dto: CreateAdminSpaceCommunityProfileDto) {
    const spaceProfile = await this.prisma.spaceProfile.findUnique({
      where: { id: dto.spaceProfileId },
      include: { communityProfile: { select: { id: true } }, user: { select: { id: true } } },
    });
    if (!spaceProfile) throw new NotFoundException('Space profile not found');
    if (spaceProfile.communityProfile) throw new ConflictException('This space partner already has a community profile');

    const validCategories = await this.prisma.category.findMany({
      where: { id: { in: dto.categoryIds }, type: 'SPACE' },
      select: { id: true },
    });
    if (validCategories.length !== dto.categoryIds.length) {
      throw new BadRequestException('One or more category IDs are invalid');
    }

    const communityProfile = await this.prisma.spaceCommunityProfile.create({
      data: {
        spaceProfileId: spaceProfile.id,
        name: dto.name,
        about: dto.about,
        logoKey: dto.logoKey,
        posterKey: dto.posterKey,
        numberOfVenues: dto.numberOfVenues,
        venueCapacity: dto.venueCapacity,
        communitySize: dto.communitySize,
        experiencesPerYear: dto.experiencesPerYear,
        activeLocations: dto.activeLocations ?? [],
        centreShowcaseImageKeys: dto.centreShowcaseImageKeys ?? [],
        videoLink: dto.videoLink,
        proposalPdfKey: dto.proposalPdfKey,
        popupDays: dto.popupDays,
        popupPrice: dto.popupPrice,
        brandingDays: dto.brandingDays,
        brandingPrice: dto.brandingPrice,
        approvalStatus: 'APPROVED',
        reviewedBy: adminId,
        reviewedAt: new Date(),
        categories: { create: dto.categoryIds.map((categoryId) => ({ categoryId })) },
        pastEvents: dto.pastEvents ? (JSON.parse(JSON.stringify(dto.pastEvents)) as Prisma.InputJsonValue) : Prisma.JsonNull,
        brandsWorkedWith: dto.brandsWorkedWith
          ? (JSON.parse(JSON.stringify(dto.brandsWorkedWith)) as Prisma.InputJsonValue)
          : Prisma.JsonNull,
      },
    });

    // Guards against an empty/all-blank object wiping the partner's existing social links.
    const hasSocialLinksUpdate = dto.socialLinks && Object.values(dto.socialLinks).some(Boolean);
    if (hasSocialLinksUpdate || dto.operatingCities?.length) {
      await this.prisma.spaceProfile.update({
        where: { id: spaceProfile.id },
        data: {
          ...(hasSocialLinksUpdate && { socialLinks: JSON.parse(JSON.stringify(dto.socialLinks)) }),
          ...(dto.operatingCities?.length && { operatingCities: dto.operatingCities }),
        },
      });
    }

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'SPACE_PROFILE_APPROVED',
      entityType: 'SPACE_COMMUNITY_PROFILE',
      entityId: communityProfile.id,
      metadata: { name: communityProfile.name, createdByAdmin: true },
    });

    void this.notificationsService
      .create(
        spaceProfile.user.id,
        'space_profile_approved',
        'Community Space Profile Activated',
        `Your community space profile "${communityProfile.name}" has been activated and is now visible to brands and communities.`,
        { spaceCommunityProfileId: communityProfile.id },
      )
      .catch((err) => this.logger.error('Failed to create space_profile_approved notification', err));

    return this.getSpaceCommunityProfileDetail(communityProfile.id);
  }

  // Full admin edit of an existing community space profile, any approvalStatus — writes
  // directly (no pendingRevision staging), unlike the space-partner-side edit flow.
  async updateSpaceCommunityProfileAsAdmin(id: string, adminId: string, dto: UpdateAdminSpaceCommunityProfileDto) {
    const existing = await this.prisma.spaceCommunityProfile.findUnique({
      where: { id },
      select: { id: true, spaceProfileId: true },
    });
    if (!existing) throw new NotFoundException('Community space profile not found');

    if (dto.categoryIds) {
      const validCategories = await this.prisma.category.findMany({
        where: { id: { in: dto.categoryIds }, type: 'SPACE' },
        select: { id: true },
      });
      if (validCategories.length !== dto.categoryIds.length) {
        throw new BadRequestException('One or more category IDs are invalid');
      }
    }

    await this.prisma.spaceCommunityProfile.update({
      where: { id },
      data: {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.about !== undefined && { about: dto.about }),
        ...(dto.logoKey !== undefined && { logoKey: dto.logoKey }),
        ...(dto.posterKey !== undefined && { posterKey: dto.posterKey || null }),
        ...(dto.numberOfVenues !== undefined && { numberOfVenues: dto.numberOfVenues }),
        ...(dto.venueCapacity !== undefined && { venueCapacity: dto.venueCapacity }),
        ...(dto.communitySize !== undefined && { communitySize: dto.communitySize }),
        ...(dto.experiencesPerYear !== undefined && { experiencesPerYear: dto.experiencesPerYear }),
        ...(dto.activeLocations !== undefined && { activeLocations: dto.activeLocations }),
        ...(dto.centreShowcaseImageKeys !== undefined && { centreShowcaseImageKeys: dto.centreShowcaseImageKeys }),
        ...(dto.videoLink !== undefined && { videoLink: dto.videoLink }),
        ...(dto.proposalPdfKey !== undefined && { proposalPdfKey: dto.proposalPdfKey || null }),
        ...(dto.popupDays !== undefined && { popupDays: dto.popupDays || null }),
        ...(dto.popupPrice !== undefined && { popupPrice: dto.popupPrice || null }),
        ...(dto.brandingDays !== undefined && { brandingDays: dto.brandingDays || null }),
        ...(dto.brandingPrice !== undefined && { brandingPrice: dto.brandingPrice || null }),
        ...(dto.categoryIds !== undefined && {
          categories: {
            deleteMany: {},
            create: dto.categoryIds.map((categoryId) => ({ categoryId })),
          },
        }),
        ...(dto.pastEvents !== undefined && {
          pastEvents: JSON.parse(JSON.stringify(dto.pastEvents)) as Prisma.InputJsonValue,
        }),
        ...(dto.brandsWorkedWith !== undefined && {
          brandsWorkedWith: JSON.parse(JSON.stringify(dto.brandsWorkedWith)) as Prisma.InputJsonValue,
        }),
        ...(dto.isHidden !== undefined && { isHidden: dto.isHidden }),
      },
    });

    const hasSocialLinksUpdate = dto.socialLinks && Object.values(dto.socialLinks).some(Boolean);
    if (hasSocialLinksUpdate || dto.operatingCities?.length) {
      await this.prisma.spaceProfile.update({
        where: { id: existing.spaceProfileId },
        data: {
          ...(hasSocialLinksUpdate && { socialLinks: JSON.parse(JSON.stringify(dto.socialLinks)) }),
          ...(dto.operatingCities?.length && { operatingCities: dto.operatingCities }),
        },
      });
    }

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'SPACE_PROFILE_EDITED_BY_ADMIN',
      entityType: 'SPACE_COMMUNITY_PROFILE',
      entityId: id,
      metadata: { name: dto.name },
    });

    return this.getSpaceCommunityProfileDetail(id);
  }

  // Quick one-click hide/unhide — doesn't touch the space partner's own access at all, only
  // whether brands/communities can discover this space.
  async setSpaceCommunityProfileVisibility(id: string, adminId: string, isHidden: boolean) {
    const existing = await this.prisma.spaceCommunityProfile.findUnique({ where: { id }, select: { id: true, name: true } });
    if (!existing) throw new NotFoundException('Community space profile not found');

    await this.prisma.spaceCommunityProfile.update({ where: { id }, data: { isHidden } });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: isHidden ? 'SPACE_PROFILE_HIDDEN' : 'SPACE_PROFILE_UNHIDDEN',
      entityType: 'SPACE_COMMUNITY_PROFILE',
      entityId: id,
      metadata: { name: existing.name },
    });

    return this.getSpaceCommunityProfileDetail(id);
  }

  // Prisma returns the categories relation nested as { category: { id, name } }[] — flatten it
  // to { id, name }[] to match what the frontend renders.
  private static flattenSpaceCommunityProfileCategories<
    T extends { categories: { category: { id: string; name: string } }[] },
  >(profile: T) {
    return { ...profile, categories: profile.categories.map((c) => c.category) };
  }

  async approveSpaceCommunityProfile(id: string, adminId: string) {
    const profile = await this.prisma.spaceCommunityProfile.findUnique({
      where: { id },
      include: { spaceProfile: { include: { user: { select: { id: true } } } } },
    });
    if (!profile) throw new NotFoundException('Community space profile not found');
    if (profile.approvalStatus !== 'PENDING')
      throw new BadRequestException('Only profiles in PENDING status can be approved');

    await this.prisma.spaceCommunityProfile.update({
      where: { id },
      data: { approvalStatus: 'APPROVED', reviewedBy: adminId, reviewedAt: new Date() },
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'SPACE_PROFILE_APPROVED',
      entityType: 'SPACE_COMMUNITY_PROFILE',
      entityId: id,
      metadata: { name: profile.name },
    });

    void this.notificationsService
      .create(
        profile.spaceProfile.user.id,
        'space_profile_approved',
        'Community Space Profile Approved',
        `Your community space profile "${profile.name}" has been approved and is now visible to brands and communities.`,
        { spaceCommunityProfileId: id },
      )
      .catch((err) => this.logger.error('Failed to create space_profile_approved notification', err));

    return { message: 'Community space profile approved successfully' };
  }

  async rejectSpaceCommunityProfile(id: string, adminId: string, dto: RejectEventDto) {
    const profile = await this.prisma.spaceCommunityProfile.findUnique({
      where: { id },
      include: { spaceProfile: { include: { user: { select: { id: true } } } } },
    });
    if (!profile) throw new NotFoundException('Community space profile not found');
    if (profile.approvalStatus !== 'PENDING')
      throw new BadRequestException('Only profiles in PENDING status can be rejected');

    await this.prisma.spaceCommunityProfile.update({
      where: { id },
      data: { approvalStatus: 'REJECTED', adminRejectionRemark: dto.remark, reviewedBy: adminId, reviewedAt: new Date() },
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'SPACE_PROFILE_REJECTED',
      entityType: 'SPACE_COMMUNITY_PROFILE',
      entityId: id,
      metadata: { name: profile.name, remark: dto.remark },
    });

    void this.notificationsService
      .create(
        profile.spaceProfile.user.id,
        'space_profile_rejected',
        'Community Space Profile Not Approved',
        `Your community space profile "${profile.name}" was not approved. Remark: ${dto.remark}`,
        { spaceCommunityProfileId: id },
      )
      .catch((err) => this.logger.error('Failed to create space_profile_rejected notification', err));

    return { message: 'Community space profile rejected successfully' };
  }

  // ── Community space profile revisions (edits to an already-APPROVED profile) ───

  async listPendingSpaceCommunityProfileRevisions(page: number, limit: number) {
    const where = { pendingRevision: { not: Prisma.JsonNull } };

    const [profiles, total] = await Promise.all([
      this.prisma.spaceCommunityProfile.findMany({
        where,
        select: AdminService.SPACE_COMMUNITY_PROFILE_SELECT,
        orderBy: { updatedAt: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.spaceCommunityProfile.count({ where }),
    ]);

    return { profiles: profiles.map((p) => AdminService.flattenSpaceCommunityProfileCategories(p)), total, page, limit };
  }

  async approveSpaceCommunityProfileRevision(id: string, adminId: string) {
    const profile = await this.prisma.spaceCommunityProfile.findUnique({
      where: { id },
      include: { spaceProfile: { include: { user: { select: { id: true } } } } },
    });
    if (!profile) throw new NotFoundException('Community space profile not found');
    if (!profile.pendingRevision) throw new NotFoundException('No pending revision for this profile');

    const changes = profile.pendingRevision as Record<string, any>;
    const { categoryIds, ...fieldChanges } = changes;

    await this.prisma.$transaction([
      this.prisma.spaceCommunityProfile.update({
        where: { id },
        data: {
          ...(fieldChanges.name !== undefined && { name: fieldChanges.name }),
          ...(fieldChanges.about !== undefined && { about: fieldChanges.about }),
          ...(fieldChanges.logoKey !== undefined && { logoKey: fieldChanges.logoKey }),
          ...(fieldChanges.posterKey !== undefined && { posterKey: fieldChanges.posterKey }),
          ...(fieldChanges.numberOfVenues !== undefined && { numberOfVenues: fieldChanges.numberOfVenues }),
          ...(fieldChanges.venueCapacity !== undefined && { venueCapacity: fieldChanges.venueCapacity }),
          ...(fieldChanges.communitySize !== undefined && { communitySize: fieldChanges.communitySize }),
          ...(fieldChanges.experiencesPerYear !== undefined && { experiencesPerYear: fieldChanges.experiencesPerYear }),
          ...(fieldChanges.activeLocations !== undefined && { activeLocations: fieldChanges.activeLocations }),
          ...(fieldChanges.centreShowcaseImageKeys !== undefined && { centreShowcaseImageKeys: fieldChanges.centreShowcaseImageKeys }),
          ...(fieldChanges.videoLink !== undefined && { videoLink: fieldChanges.videoLink }),
          ...(fieldChanges.proposalPdfKey !== undefined && { proposalPdfKey: fieldChanges.proposalPdfKey }),
          ...(fieldChanges.popupDays !== undefined && { popupDays: fieldChanges.popupDays }),
          ...(fieldChanges.popupPrice !== undefined && { popupPrice: fieldChanges.popupPrice }),
          ...(fieldChanges.brandingDays !== undefined && { brandingDays: fieldChanges.brandingDays }),
          ...(fieldChanges.brandingPrice !== undefined && { brandingPrice: fieldChanges.brandingPrice }),
          ...(fieldChanges.pastEvents !== undefined && {
            pastEvents: JSON.parse(JSON.stringify(fieldChanges.pastEvents)) as Prisma.InputJsonValue,
          }),
          ...(fieldChanges.brandsWorkedWith !== undefined && {
            brandsWorkedWith: JSON.parse(JSON.stringify(fieldChanges.brandsWorkedWith)) as Prisma.InputJsonValue,
          }),
          pendingRevision: Prisma.JsonNull,
          reviewedBy: adminId,
          reviewedAt: new Date(),
        },
      }),
      ...(Array.isArray(categoryIds)
        ? [
          this.prisma.spaceCommunityProfileCategory.deleteMany({ where: { spaceCommunityProfileId: id } }),
          this.prisma.spaceCommunityProfileCategory.createMany({
            data: (categoryIds as string[]).map((categoryId) => ({ spaceCommunityProfileId: id, categoryId })),
          }),
        ]
        : []),
    ]);

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'SPACE_PROFILE_REVISION_APPROVED',
      entityType: 'SPACE_COMMUNITY_PROFILE',
      entityId: id,
    });

    void this.notificationsService
      .create(
        profile.spaceProfile.user.id,
        'space_profile_changes_approved',
        'Your changes are live',
        `Your updates to "${profile.name}" have been approved and are now live.`,
        { spaceCommunityProfileId: id },
      )
      .catch((err) => this.logger.error('Failed to create space_profile_changes_approved notification', err));

    return { message: 'Revision approved and applied' };
  }

  async rejectSpaceCommunityProfileRevision(id: string, adminId: string, dto: RejectEventDto) {
    const profile = await this.prisma.spaceCommunityProfile.findUnique({
      where: { id },
      include: { spaceProfile: { include: { user: { select: { id: true } } } } },
    });
    if (!profile) throw new NotFoundException('Community space profile not found');
    if (!profile.pendingRevision) throw new NotFoundException('No pending revision for this profile');

    await this.prisma.spaceCommunityProfile.update({
      where: { id },
      data: { pendingRevision: Prisma.JsonNull, reviewedBy: adminId, reviewedAt: new Date() },
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'SPACE_PROFILE_REVISION_REJECTED',
      entityType: 'SPACE_COMMUNITY_PROFILE',
      entityId: id,
      metadata: { remark: dto.remark },
    });

    void this.notificationsService
      .create(
        profile.spaceProfile.user.id,
        'space_profile_changes_rejected',
        'Changes not approved',
        `Your updates to "${profile.name}" were not approved. Remark: ${dto.remark}`,
        { spaceCommunityProfileId: id },
      )
      .catch((err) => this.logger.error('Failed to create space_profile_changes_rejected notification', err));

    return { message: 'Revision rejected' };
  }

  async approveBrandProfile(id: string, adminId: string) {
    const profile = await this.prisma.brandProfile.findUnique({
      where: { id },
      include: { user: { select: { id: true } } },
    });
    if (!profile) throw new NotFoundException('Brand profile not found');
    if (profile.approvalStatus !== 'PENDING')
      throw new BadRequestException('Only profiles in PENDING status can be approved');

    await this.prisma.brandProfile.update({
      where: { id },
      data: { approvalStatus: 'APPROVED' },
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'BRAND_PROFILE_APPROVED',
      entityType: 'BRAND_PROFILE',
      entityId: id,
      metadata: { brandName: profile.brandName },
    });

    void this.notificationsService
      .create(
        profile.user.id,
        'brand_profile_approved',
        'Brand Profile Approved',
        `Your brand profile "${profile.brandName}" has been approved.`,
        { brandProfileId: id },
      )
      .catch((err) => this.logger.error('Failed to create brand_profile_approved notification', err));

    return { message: 'Brand profile approved successfully' };
  }

  async rejectBrandProfile(id: string, adminId: string, dto: RejectEventDto) {
    const profile = await this.prisma.brandProfile.findUnique({
      where: { id },
      include: { user: { select: { id: true } } },
    });
    if (!profile) throw new NotFoundException('Brand profile not found');
    if (profile.approvalStatus !== 'PENDING')
      throw new BadRequestException('Only profiles in PENDING status can be rejected');

    await this.prisma.brandProfile.update({
      where: { id },
      data: { approvalStatus: 'REJECTED' },
    });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'BRAND_PROFILE_REJECTED',
      entityType: 'BRAND_PROFILE',
      entityId: id,
      metadata: { brandName: profile.brandName, remark: dto.remark },
    });

    void this.notificationsService
      .create(
        profile.user.id,
        'brand_profile_rejected',
        'Brand Profile Not Approved',
        `Your brand profile "${profile.brandName}" was not approved. Remark: ${dto.remark}`,
        { brandProfileId: id },
      )
      .catch((err) => this.logger.error('Failed to create brand_profile_rejected notification', err));

    return { message: 'Brand profile rejected successfully' };
  }

  // ─── Order management ────────────────────────────────────────────────────────

  async listOrders(query: ListOrdersQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where: any = {};
    if (query.eventId) where.eventId = query.eventId;
    if (query.userId) where.userId = query.userId;
    if (query.status) where.status = query.status;
    if (query.bookingId) where.bookingId = { contains: query.bookingId, mode: 'insensitive' };
    if (query.from || query.to) {
      where.createdAt = {};
      if (query.from) where.createdAt.gte = new Date(query.from);
      if (query.to) where.createdAt.lte = new Date(query.to);
    }
    if (query.hostProfileId) {
      where.event = { hostProfileId: query.hostProfileId };
    }

    const [orders, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        select: {
          id: true,
          bookingId: true,
          status: true,
          subtotal: true,
          discountAmount: true,
          platformFee: true,
          taxAmount: true,
          totalAmount: true,
          confirmedAt: true,
          cancelledAt: true,
          createdAt: true,
          user: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } },
          event: {
            select: {
              id: true,
              title: true,
              eventDate: true,
              city: true,
              hostProfile: { select: { id: true, displayName: true } },
            },
          },
          coupon: { select: { code: true, discountType: true, discountValue: true } },
          items: {
            select: {
              id: true,
              quantity: true,
              unitPrice: true,
              ticket: { select: { id: true, name: true } },
              _count: { select: { attendees: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.order.count({ where }),
    ]);

    return { orders, total, page, limit };
  }

  async getOrderDetail(orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        user: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } },
        event: {
          select: {
            id: true,
            title: true,
            eventDate: true,
            startTime: true,
            endTime: true,
            venueName: true,
            fullAddress: true,
            city: true,
            hostProfile: { select: { id: true, displayName: true, userId: true } },
          },
        },
        coupon: { select: { code: true, discountType: true, discountValue: true } },
        items: {
          include: {
            ticket: { select: { id: true, name: true, description: true, price: true } },
            attendees: true,
          },
        },
      },
    });

    if (!order) throw new NotFoundException('Order not found');
    return order;
  }

  // ─── Interests ───────────────────────────────────────────────────────────────

  private toSlug(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, '')
      .trim()
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-');
  }

  private async signInterest<T extends { image: string | null }>(interest: T): Promise<T> {
    return {
      ...interest,
      image: interest.image
        ? await this.storageService.getPresignedDownloadUrl(interest.image)
        : null,
    };
  }

  async createInterest(dto: CreateInterestDto) {
    const slug = this.toSlug(dto.name);
    const existing = await this.prisma.interest.findFirst({
      where: { OR: [{ name: dto.name }, { slug }] },
    });
    if (existing) throw new ConflictException('An interest with this name already exists');

    const interest = await this.prisma.interest.create({
      data: { name: dto.name, slug, description: dto.description, image: dto.image },
    });
    void this.interestsService.invalidateCache();
    return this.signInterest(interest);
  }

  async getInterests() {
    const interests = await this.prisma.interest.findMany({
      orderBy: { name: 'asc' },
      include: {
        categoryMappings: {
          include: { category: { select: { id: true, name: true } } },
        },
      },
    });
    return Promise.all(interests.map((i) => this.signInterest(i)));
  }

  async getInterestById(id: string) {
    const interest = await this.prisma.interest.findUnique({
      where: { id },
      include: {
        categoryMappings: {
          include: { category: { select: { id: true, name: true } } },
        },
      },
    });
    if (!interest) throw new NotFoundException('Interest not found');
    return this.signInterest(interest);
  }

  async setInterestCategories(id: string, categoryIds: string[]) {
    const interest = await this.prisma.interest.findUnique({ where: { id } });
    if (!interest) throw new NotFoundException('Interest not found');

    const uniqueCategoryIds = [...new Set(categoryIds)];

    await this.prisma.$transaction([
      this.prisma.interestCategory.deleteMany({ where: { interestId: id } }),
      this.prisma.interestCategory.createMany({
        data: uniqueCategoryIds.map((categoryId) => ({ interestId: id, categoryId })),
      }),
    ]);

    return this.getInterestById(id);
  }

  async updateInterest(id: string, dto: UpdateInterestDto) {
    const interest = await this.prisma.interest.findUnique({ where: { id } });
    if (!interest) throw new NotFoundException('Interest not found');

    const slug = dto.name ? this.toSlug(dto.name) : undefined;

    if (slug && slug !== interest.slug) {
      const conflict = await this.prisma.interest.findFirst({
        where: { slug, NOT: { id } },
      });
      if (conflict) throw new ConflictException('An interest with this name already exists');
    }

    const updated = await this.prisma.interest.update({
      where: { id },
      data: {
        ...(dto.name && { name: dto.name, slug }),
        ...(dto.description !== undefined && { description: dto.description }),
        ...(dto.image !== undefined && { image: dto.image }),
      },
    });
    void this.interestsService.invalidateCache();
    return this.signInterest(updated);
  }

  // ─── Platform Config ────────────────────────────────────────────────────────

  async getPlatformConfig() {
    const configs = await this.prisma.platformConfig.findMany();
    return Object.fromEntries(configs.map((c) => [c.key, c.value]));
  }

  async updateGstRate(dto: UpdateGstRateDto) {
    await this.prisma.platformConfig.upsert({
      where: { key: 'gst_rate' },
      create: { key: 'gst_rate', value: String(dto.gstRate) },
      update: { value: String(dto.gstRate) },
    });
    await this.redis.del('platform_config:gst_rate');
    return { gstRate: dto.gstRate };
  }

  async updateSubscriptionPlanFeeRate(plan: string, dto: UpdatePlanFeeRateDto) {
    const existing = await this.prisma.subscriptionPlan.findUnique({ where: { plan: plan as any } });
    if (!existing) throw new NotFoundException(`Subscription plan '${plan}' not found`);
    const updated = await this.prisma.subscriptionPlan.update({
      where: { plan: plan as any },
      data: { platformFeeRate: dto.feeRate },
    });
    return { plan: updated.plan, platformFeeRate: updated.platformFeeRate };
  }

  // ─── Host Fee Promos ────────────────────────────────────────────────────────

  async createHostFeePromo(hostProfileId: string, dto: CreateHostFeePromoDto) {
    const host = await this.prisma.hostProfile.findUnique({ where: { id: hostProfileId }, select: { id: true } });
    if (!host) throw new NotFoundException('Host profile not found');
    return this.prisma.hostFeePromo.create({
      data: {
        hostProfileId,
        discountType: dto.discountType,
        discountValue: dto.discountValue,
        validFrom: dto.validFrom ? new Date(dto.validFrom) : null,
        validUntil: dto.validUntil ? new Date(dto.validUntil) : null,
        maxEvents: dto.maxEvents ?? null,
      },
    });
  }

  async getHostFeePromos(hostProfileId: string) {
    const host = await this.prisma.hostProfile.findUnique({ where: { id: hostProfileId }, select: { id: true } });
    if (!host) throw new NotFoundException('Host profile not found');
    return this.prisma.hostFeePromo.findMany({
      where: { hostProfileId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async updateHostFeePromo(hostProfileId: string, promoId: string, dto: UpdateHostFeePromoDto) {
    const promo = await this.prisma.hostFeePromo.findFirst({ where: { id: promoId, hostProfileId } });
    if (!promo) throw new NotFoundException('Fee promo not found');
    return this.prisma.hostFeePromo.update({
      where: { id: promoId },
      data: {
        ...(dto.isActive !== undefined && { isActive: dto.isActive }),
        ...(dto.validUntil !== undefined && { validUntil: new Date(dto.validUntil) }),
      },
    });
  }

  async approveCampaign(id: string, adminId: string) {
    const campaign = await this.prisma.campaign.findUnique({
      where: { id },
      include: { brandProfile: { include: { user: { select: { id: true } } } } },
    });
    if (!campaign) throw new NotFoundException('Campaign not found');
    if (campaign.status !== 'UNDER_REVIEW')
      throw new BadRequestException('Only campaigns in UNDER_REVIEW status can be approved');

    const { count } = await this.prisma.campaign.updateMany({
      where: { id, status: 'UNDER_REVIEW' },
      data: { status: 'PUBLISHED' },
    });
    if (count === 0)
      throw new BadRequestException('Campaign is no longer under review');

    const brandUser = campaign.brandProfile.user;

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'CAMPAIGN_APPROVED' as any,
      entityType: 'CAMPAIGN',
      entityId: id,
      metadata: { name: campaign.name },
    });

    void this.notificationsService
      .create(
        brandUser.id,
        'campaign_approved',
        'Campaign Approved',
        `Your campaign "${campaign.name}" has been approved and is now published.`,
        { campaignId: id },
      )
      .catch((err) => this.logger.error('Failed to create campaign_approved notification', err));

    return { message: 'Campaign approved successfully' };
  }

  async rejectCampaign(id: string, adminId: string, dto: RejectEventDto) {
    const campaign = await this.prisma.campaign.findUnique({
      where: { id },
      include: { brandProfile: { include: { user: { select: { id: true } } } } },
    });
    if (!campaign) throw new NotFoundException('Campaign not found');
    if (campaign.status !== 'UNDER_REVIEW')
      throw new BadRequestException('Only campaigns in UNDER_REVIEW status can be rejected');

    const { count } = await this.prisma.campaign.updateMany({
      where: { id, status: 'UNDER_REVIEW' },
      data: { status: 'REJECTED', adminRejectionRemark: dto.remark },
    });
    if (count === 0)
      throw new BadRequestException('Campaign is no longer under review');

    const brandUser = campaign.brandProfile.user;

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'CAMPAIGN_REJECTED' as any,
      entityType: 'CAMPAIGN',
      entityId: id,
      metadata: { name: campaign.name, remark: dto.remark },
    });

    void this.notificationsService
      .create(
        brandUser.id,
        'campaign_rejected',
        'Campaign Not Approved',
        `Your campaign "${campaign.name}" was not approved. Remark: ${dto.remark}`,
        { campaignId: id },
      )
      .catch((err) => this.logger.error('Failed to create campaign_rejected notification', err));

    return { message: 'Campaign rejected successfully' };
  }

  async updateCampaign(id: string, adminId: string, dto: UpdateAdminCampaignDto) {
    const campaign = await this.prisma.campaign.findUnique({
      where: { id },
      include: { brandProfile: { select: { userId: true } } },
    });
    if (!campaign) throw new NotFoundException('Campaign not found');

    const startDate = dto.startDate !== undefined ? new Date(dto.startDate) : campaign.startDate;
    const endDate = dto.endDate !== undefined ? new Date(dto.endDate) : campaign.endDate;
    if (endDate < startDate) throw new BadRequestException('End date cannot be before start date');

    const data: Prisma.CampaignUpdateInput = {
      ...(dto.name !== undefined && { name: dto.name }),
      ...(dto.goal !== undefined && { goal: dto.goal }),
      ...(dto.locations !== undefined && { locations: dto.locations }),
      ...(dto.audience !== undefined && { audience: dto.audience }),
      ...(dto.startDate !== undefined && { startDate }),
      ...(dto.endDate !== undefined && { endDate }),
      ...(dto.offerType !== undefined && { offerType: dto.offerType }),
      ...(dto.budgetAmount !== undefined && { budgetAmount: dto.budgetAmount }),
      ...(dto.budgetCurrency !== undefined && { budgetCurrency: dto.budgetCurrency }),
      ...(dto.barterElements !== undefined && { barterElements: dto.barterElements }),
      ...(dto.description !== undefined && { description: dto.description }),
    };
    const changedFields = Object.keys(data);
    if (!changedFields.length) throw new BadRequestException('No campaign changes provided');

    await this.prisma.campaign.update({ where: { id }, data });

    this.auditLogService.log({
      actorId: adminId,
      actorRole: 'ADMIN',
      action: 'CAMPAIGN_EDITED_BY_ADMIN',
      entityType: 'CAMPAIGN',
      entityId: id,
      metadata: { name: campaign.name, changedFields },
    });

    void this.notificationsService
      .create(
        campaign.brandProfile.userId,
        'campaign_updated_by_admin',
        'Campaign Updated',
        `Meetday updated your campaign "${dto.name ?? campaign.name}".`,
        { campaignId: id, changedFields },
      )
      .catch((err) => this.logger.error('Failed to create campaign_updated_by_admin notification', err));

    return this.getCampaignDetail(id);
  }

  async listPendingCampaigns(page: number, limit: number) {
    const where = { status: 'UNDER_REVIEW' as const };
    const [campaigns, total] = await Promise.all([
      this.prisma.campaign.findMany({
        where,
        include: {
          brandProfile: {
            select: {
              id: true,
              brandName: true,
              user: { select: { firstName: true, lastName: true, email: true } },
            },
          },
        },
        orderBy: { createdAt: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.campaign.count({ where }),
    ]);

    return { campaigns, total, page, limit };
  }

  async getCampaignDetail(id: string) {
    const campaign = await this.prisma.campaign.findUnique({
      where: { id },
      include: {
        brandProfile: {
          select: {
            id: true,
            brandName: true,
            user: { select: { firstName: true, lastName: true, email: true } },
          },
        },
      },
    });
    if (!campaign) throw new NotFoundException('Campaign not found');
    return campaign;
  }

  async listAllCampaigns(query: ListCampaignsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where: any = {};
    if (query.status) where.status = query.status;
    if (query.city) {
      where.locations = {
        has: query.city,
      };
    }
    if (query.brandProfileId) where.brandProfileId = query.brandProfileId;

    const [campaigns, total] = await Promise.all([
      this.prisma.campaign.findMany({
        where,
        include: {
          brandProfile: {
            select: {
              id: true,
              brandName: true,
              user: { select: { firstName: true, lastName: true, email: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.campaign.count({ where }),
    ]);

    return { campaigns, total, page, limit };
  }

  async listCampaignDeals(status?: 'PENDING_APPROVAL' | 'CHANGES_REQUESTED' | 'APPROVED') {
    const deals = await this.prisma.sponsorshipDeal.findMany({
      where: {
        ...(status && { status }),
        sponsorshipInterest: { campaignId: { not: null } },
      },
      include: {
        sponsorshipInterest: {
          select: {
            id: true,
            campaign: { select: { id: true, name: true } },
            hostProfile: { select: { displayName: true, communityProfile: { select: { name: true } } } },
            brandProfile: { select: { id: true, brandName: true } },
          },
        },
        report: { select: { id: true } },
      },
      orderBy: [{ approvedAt: 'desc' }, { updatedAt: 'desc' }],
    });

    return Promise.all(
      deals.map(async (d) => {
        let breakdown: { platformFeeAmount: Prisma.Decimal | number | null; transactionFeeAmount: Prisma.Decimal | number | null; taxAmount: Prisma.Decimal | number | null; totalAmount: Prisma.Decimal | number | null } = {
          platformFeeAmount: d.platformFeeAmount,
          transactionFeeAmount: d.transactionFeeAmount,
          taxAmount: d.taxAmount,
          totalAmount: d.totalAmount,
        };
        if (d.transactionFeeAmount == null) {
          const gstConfig = await this.prisma.platformConfig.findUnique({ where: { key: 'gst_rate' } });
          const gstRate = gstConfig ? parseFloat(gstConfig.value) : DEFAULT_SPONSORSHIP_GST_RATE;
          breakdown = computeDealPaymentBreakdown(Number(d.sponsorshipAmount), gstRate);
        }

        return {
          id: d.id,
          sponsorshipInterestId: d.sponsorshipInterest.id,
          proposalId: d.sponsorshipInterest.campaign?.id,
          proposalName: d.sponsorshipInterest.campaign?.name,
          communityName:
            d.sponsorshipInterest.hostProfile?.communityProfile?.name ??
            d.sponsorshipInterest.hostProfile?.displayName ??
            'Community',
          brandName: d.sponsorshipInterest.brandProfile.brandName,
          projectName: d.projectName,
          startDate: d.startDate,
          endDate: d.endDate,
          time: d.time,
          sponsorshipCategory: d.sponsorshipCategory,
          sponsorshipAmount: d.sponsorshipAmount,
          venue: d.venue,
          barterElements: d.barterElements,
          deliverables: d.deliverables,
          otherTerms: d.otherTerms,
          additionalNotes: d.additionalNotes,
          status: d.status,
          version: d.version,
          changeRequestNote: d.changeRequestNote,
          approvedAt: d.approvedAt,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
          hasReport: !!d.report,
          paymentStatus: d.paymentStatus,
          paymentMode: d.paymentMode,
          ...breakdown,
          paymentExpiresAt: d.paymentExpiresAt,
          paidAt: d.paidAt,
          razorpayPaymentId: d.razorpayPaymentId,
          invoicePdfKey: d.invoicePdfKey,
        };
      }),
    );
  }
}
