import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';
import { Prisma, SpaceChatSenderType, SpaceInterestRequesterType, ChatMessageType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { TeamAccessService } from '../../common/team-access/team-access.service';
import { ADMIN_ALERT_EMAILS } from '../../common/mail/admin-recipients.constant';
import { redactPersonalInfo } from '../../common/utils/redact-personal-info.util';
import { UpdateSpaceProfileDto } from './dto/update-space-profile.dto';
import { ActivateSpaceCommunityDto } from './dto/activate-space-community.dto';
import { CreateSpaceInterestDto } from './dto/create-space-interest.dto';
import { ListSpaceChatsQueryDto } from './dto/list-space-chats-query.dto';
import { SendSpaceChatMessageDto } from './dto/send-space-chat-message.dto';
import { UpsertSpaceDealDto } from './dto/upsert-space-deal.dto';
import { RequestSpaceDealChangesDto } from './dto/request-space-deal-changes.dto';
import { UpsertSpaceDealReportDto } from './dto/upsert-space-deal-report.dto';
import { DealPaymentService } from '../../common/deal-payment/deal-payment.service';
import { VerifySponsorshipDealPaymentDto } from '../sponsorship/dto/verify-sponsorship-deal-payment.dto';

type PastEventLike = { name?: string; description?: string; imageKeys?: string[] };
type BrandWorkedWithLike = { brandName?: string; logoKey?: string; url?: string };

@Injectable()
export class SpacesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storageService: StorageService,
    @InjectQueue('mail') private readonly mailQueue: Queue,
    private readonly notificationsService: NotificationsService,
    private readonly auditLogService: AuditLogService,
    private readonly teamAccessService: TeamAccessService,
    private readonly dealPaymentService: DealPaymentService,
  ) {}

  async getMe(userId: string) {
    const spaceProfile = await this.prisma.spaceProfile.findUnique({
      where: { userId },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            phone: true,
            firstName: true,
            lastName: true,
            avatarUrl: true,
            isActive: true,
          },
        },
      },
    });

    if (!spaceProfile) {
      throw new NotFoundException('Space Partner profile not found');
    }

    return spaceProfile;
  }

  async updateProfile(userId: string, dto: UpdateSpaceProfileDto) {
    const existing = await this.prisma.spaceProfile.findUnique({ where: { userId } });
    if (!existing) {
      throw new NotFoundException('Space Partner profile not found');
    }

    const updated = await this.prisma.spaceProfile.update({
      where: { userId },
      data: {
        ...(dto.businessName !== undefined && { businessName: dto.businessName }),
        ...(dto.operatingCities !== undefined && { operatingCities: dto.operatingCities }),
        ...(dto.phone !== undefined && { phone: dto.phone }),
      },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            phone: true,
            firstName: true,
            lastName: true,
            avatarUrl: true,
          },
        },
      },
    });

    return updated;
  }

  private async withPastEventImageUrls(pastEvents: PastEventLike[] | null | undefined) {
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

  private async withBrandsWorkedWithLogoUrls(brandsWorkedWith: BrandWorkedWithLike[] | null | undefined) {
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

  private async withSpaceCommunityMediaUrls(profile: {
    logoKey: string;
    posterKey?: string | null;
    proposalPdfKey?: string | null;
    centreShowcaseImageKeys?: string[];
    pendingRevision?: Prisma.JsonValue;
    pastEvents?: Prisma.JsonValue;
    brandsWorkedWith?: Prisma.JsonValue;
    categories: { category: { id: string; name: string } }[];
    [key: string]: unknown;
  }) {
    const { categories, ...rest } = profile;
    const [logoUrl, posterUrl, proposalPdfUrl, centreShowcaseUrls] = await Promise.all([
      profile.logoKey ? this.storageService.getPresignedDownloadUrl(profile.logoKey) : null,
      profile.posterKey ? this.storageService.getPresignedDownloadUrl(profile.posterKey) : null,
      profile.proposalPdfKey ? this.storageService.getPresignedDownloadUrl(profile.proposalPdfKey) : null,
      Promise.all((profile.centreShowcaseImageKeys ?? []).map((key) => this.storageService.getPresignedDownloadUrl(key))),
    ]);

    let pendingRevision = profile.pendingRevision as
      | (Record<string, unknown> & {
          logoKey?: string;
          posterKey?: string;
          pastEvents?: PastEventLike[];
          brandsWorkedWith?: BrandWorkedWithLike[];
        })
      | null
      | undefined;
    if (pendingRevision) {
      const [revisionLogoUrl, revisionPosterUrl, revisionPastEvents, revisionBrandsWorkedWith] = await Promise.all([
        pendingRevision.logoKey ? this.storageService.getPresignedDownloadUrl(pendingRevision.logoKey) : undefined,
        pendingRevision.posterKey ? this.storageService.getPresignedDownloadUrl(pendingRevision.posterKey) : undefined,
        this.withPastEventImageUrls(pendingRevision.pastEvents),
        this.withBrandsWorkedWithLogoUrls(pendingRevision.brandsWorkedWith),
      ]);
      pendingRevision = {
        ...pendingRevision,
        logoUrl: revisionLogoUrl,
        posterUrl: revisionPosterUrl,
        pastEvents: revisionPastEvents,
        brandsWorkedWith: revisionBrandsWorkedWith,
      };
    }

    return {
      ...rest,
      logoUrl,
      posterUrl,
      proposalPdfUrl,
      centreShowcaseUrls,
      pendingRevision: pendingRevision ?? null,
      pastEvents: await this.withPastEventImageUrls(profile.pastEvents as PastEventLike[] | undefined),
      brandsWorkedWith: await this.withBrandsWorkedWithLogoUrls(profile.brandsWorkedWith as BrandWorkedWithLike[] | undefined),
      categories: categories.map((c) => c.category),
    };
  }

  async getCommunityProfile(userId: string) {
    const spaceProfile = await this.prisma.spaceProfile.findUnique({ where: { userId }, select: { id: true } });
    if (!spaceProfile) throw new NotFoundException('Space Partner profile not found');

    const communityProfile = await this.prisma.spaceCommunityProfile.findUnique({
      where: { spaceProfileId: spaceProfile.id },
      include: { categories: { include: { category: true } } },
    });
    if (!communityProfile) return null;

    return this.withSpaceCommunityMediaUrls(communityProfile);
  }

  // A brand-new or not-yet-approved (PENDING/REJECTED) profile is edited directly and reset
  // to PENDING. An already-APPROVED profile's edits are staged as a `pendingRevision` snapshot
  // instead — mirrors HostsService.activateCommunityProfile exactly.
  async activateCommunityProfile(userId: string, dto: ActivateSpaceCommunityDto) {
    const spaceProfile = await this.prisma.spaceProfile.findUnique({
      where: { userId },
      select: { id: true, businessName: true, user: { select: { firstName: true } } },
    });
    if (!spaceProfile) throw new NotFoundException('Space Partner profile not found');

    const validCategories = await this.prisma.category.findMany({
      where: { id: { in: dto.categoryIds }, type: 'SPACE' },
      select: { id: true },
    });
    if (validCategories.length !== dto.categoryIds.length) {
      throw new BadRequestException('One or more category IDs are invalid');
    }

    const existing = await this.prisma.spaceCommunityProfile.findUnique({
      where: { spaceProfileId: spaceProfile.id },
      select: { id: true, approvalStatus: true },
    });

    let communityProfile: { id: string; name: string };
    let isRevision = false;

    if (existing && existing.approvalStatus === 'APPROVED') {
      isRevision = true;
      communityProfile = await this.prisma.spaceCommunityProfile.update({
        where: { id: existing.id },
        data: { pendingRevision: JSON.parse(JSON.stringify(dto)) as Prisma.InputJsonValue },
      });
    } else {
      const { categoryIds, pastEvents, brandsWorkedWith, ...fields } = dto;
      const pastEventsJson =
        pastEvents !== undefined ? (JSON.parse(JSON.stringify(pastEvents)) as Prisma.InputJsonValue) : Prisma.JsonNull;
      const brandsWorkedWithJson =
        brandsWorkedWith !== undefined
          ? (JSON.parse(JSON.stringify(brandsWorkedWith)) as Prisma.InputJsonValue)
          : Prisma.JsonNull;
      communityProfile = await this.prisma.spaceCommunityProfile.upsert({
        where: { spaceProfileId: spaceProfile.id },
        create: { ...fields, spaceProfileId: spaceProfile.id, pastEvents: pastEventsJson, brandsWorkedWith: brandsWorkedWithJson },
        update: {
          ...fields,
          pastEvents: pastEventsJson,
          brandsWorkedWith: brandsWorkedWithJson,
          approvalStatus: 'PENDING',
          adminRejectionRemark: null,
          reviewedBy: null,
          reviewedAt: null,
        },
      });

      await this.prisma.$transaction([
        this.prisma.spaceCommunityProfileCategory.deleteMany({ where: { spaceCommunityProfileId: communityProfile.id } }),
        this.prisma.spaceCommunityProfileCategory.createMany({
          data: categoryIds.map((categoryId) => ({ spaceCommunityProfileId: communityProfile.id, categoryId })),
        }),
      ]);
    }

    const admins = await this.prisma.user.findMany({
      where: { isActive: true, role: { name: { in: ['SUPER_ADMIN', 'CITY_ADMIN', 'MODERATOR'] } } },
      select: { id: true, email: true },
    });
    void Promise.allSettled(
      admins.map((admin) =>
        this.notificationsService.create(
          admin.id,
          isRevision ? 'space_profile_revision_submitted' : 'space_profile_pending_review',
          isRevision ? 'Community Space edit pending review' : 'Community Space pending review',
          isRevision
            ? `An edit to "${communityProfile.name}" is awaiting approval.`
            : `"${communityProfile.name}" is awaiting approval.`,
          { spaceCommunityProfileId: communityProfile.id },
        ),
      ),
    );

    for (const to of ADMIN_ALERT_EMAILS) {
      void this.mailQueue
        .add('community-profile-submitted', {
          to,
          hostName: spaceProfile.user.firstName,
          communityName: communityProfile.name,
        })
        .catch(() => undefined);
    }

    this.auditLogService.log({
      actorId: userId,
      actorRole: 'SPACE_PARTNER',
      action: isRevision ? 'SPACE_PROFILE_REVISION_SUBMITTED' : 'SPACE_PROFILE_SUBMITTED',
      entityType: 'SPACE_COMMUNITY_PROFILE',
      entityId: communityProfile.id,
      metadata: { isRevision },
    });

    return this.getCommunityProfile(userId);
  }

  async deactivateCommunityProfile(userId: string) {
    const spaceProfile = await this.prisma.spaceProfile.findUnique({ where: { userId }, select: { id: true } });
    if (!spaceProfile) throw new NotFoundException('Space Partner profile not found');

    await this.prisma.spaceCommunityProfile.deleteMany({ where: { spaceProfileId: spaceProfile.id } });
  }

  // Public-ish browse list for brands/communities — admin-approved and not admin-hidden spaces
  // only, mirrors SponsorshipService.listApprovedCommunities' shape/pattern for host communities.
  async listApprovedCommunities() {
    const profiles = await this.prisma.spaceCommunityProfile.findMany({
      where: { approvalStatus: 'APPROVED', isHidden: false },
      select: {
        id: true,
        spaceProfileId: true,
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
        pastEvents: true,
        brandsWorkedWith: true,
        categories: { select: { category: { select: { id: true, name: true } } } },
        spaceProfile: {
          select: {
            businessName: true,
            operatingCities: true,
            socialLinks: true,
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });

    const spaces = await Promise.all(
      profiles.map(async ({ logoKey, posterKey, centreShowcaseImageKeys, categories, spaceProfile, pastEvents, brandsWorkedWith, ...rest }) => ({
        ...rest,
        logoUrl: logoKey ? await this.storageService.getPresignedDownloadUrl(logoKey) : null,
        posterUrl: posterKey ? await this.storageService.getPresignedDownloadUrl(posterKey) : null,
        centreShowcaseUrls: await Promise.all(
          (centreShowcaseImageKeys ?? []).map((key) => this.storageService.getPresignedDownloadUrl(key)),
        ),
        categories: categories.map((c) => c.category),
        businessName: spaceProfile?.businessName ?? null,
        operatingCities: spaceProfile?.operatingCities ?? [],
        socialLinks: spaceProfile?.socialLinks ?? null,
        pastEvents: await this.withPastEventImageUrls(pastEvents as PastEventLike[] | null),
        brandsWorkedWith: await this.withBrandsWorkedWithLogoUrls(brandsWorkedWith as BrandWorkedWithLike[] | null),
      })),
    );

    return { spaces, total: spaces.length };
  }

  // ── Community Space interest + chat (Brand/Community ↔ Space Partner) ──────────────────
  // Simpler cousin of SponsorshipService's TriChat: request -> accept/decline -> chat. No
  // deal/payment lifecycle — spaces are booked/negotiated entirely within the chat itself.

  private async getOwnSpaceRelatedProfiles(userId: string) {
    const [hostProfileIds, brandProfileIds, spaceProfile] = await Promise.all([
      this.teamAccessService.getHostProfileIds(userId),
      this.teamAccessService.getBrandProfileIds(userId),
      this.prisma.spaceProfile.findUnique({ where: { userId }, select: { id: true } }),
    ]);
    return {
      hostProfileId: hostProfileIds[0] ?? null,
      brandProfileId: brandProfileIds[0] ?? null,
      spaceProfileId: spaceProfile?.id ?? null,
    };
  }

  // Brand or Community expresses interest in a Community Space — idempotent, notifies the
  // space partner (who decides whether to accept) and confirms back to the requester.
  async markSpaceInterest(userId: string, spaceCommunityProfileId: string, dto: CreateSpaceInterestDto) {
    const space = await this.prisma.spaceCommunityProfile.findUnique({
      where: { id: spaceCommunityProfileId },
      select: { id: true, name: true, approvalStatus: true, isHidden: true, spaceProfile: { select: { userId: true } } },
    });
    if (!space || space.approvalStatus !== 'APPROVED' || space.isHidden) {
      throw new NotFoundException('Community Space not found');
    }

    const { hostProfileId, brandProfileId } = await this.getOwnSpaceRelatedProfiles(userId);
    if (!hostProfileId && !brandProfileId) {
      throw new BadRequestException('Only brand or community accounts can express interest in a Community Space');
    }
    // An account with BOTH a brand and a community profile (rare, but real — e.g. a test
    // account) is otherwise ambiguous: `dto.asRole` tells us which dashboard the click actually
    // came from, so it isn't silently misfiled as the other type. Falls back to brand-first only
    // when the caller didn't say (older clients / genuinely single-profile accounts).
    const requesterType: SpaceInterestRequesterType =
      dto.asRole === 'COMMUNITY' && hostProfileId
        ? 'COMMUNITY'
        : dto.asRole === 'BRAND' && brandProfileId
          ? 'BRAND'
          : brandProfileId
            ? 'BRAND'
            : 'COMMUNITY';

    const existing = await this.prisma.spaceInterest.findUnique({
      where:
        requesterType === 'BRAND'
          ? { spaceCommunityProfileId_brandProfileId: { spaceCommunityProfileId, brandProfileId: brandProfileId! } }
          : { spaceCommunityProfileId_hostProfileId: { spaceCommunityProfileId, hostProfileId: hostProfileId! } },
    });
    if (existing) {
      if (dto.interestType && (existing as any).interestType !== dto.interestType) {
        await this.prisma.spaceInterest.update({
          where: { id: existing.id },
          data: { interestType: dto.interestType } as any,
        });
      }
      return {
        message: 'Already interested',
        alreadyInterested: true,
        interestId: existing.id,
        chatStatus: existing.chatStatus,
        interestType: dto.interestType || (existing as any).interestType || null,
      };
    }

    const typeLabels: Record<string, string> = {
      NAMING_RIGHTS: 'Naming Rights',
      PHYSICAL_BRANDING: 'Physical Branding',
      SAMPLING_DEMO: 'Sampling & Demo',
      POPUPS_EXPERIENCES: 'Pop-ups & Experiences',
    };
    const typeLabel = (dto.interestType && typeLabels[dto.interestType]) || 'Collaboration';

    const interest = await this.prisma.spaceInterest.create({
      data: {
        spaceCommunityProfileId,
        requesterType,
        brandProfileId: requesterType === 'BRAND' ? brandProfileId : null,
        hostProfileId: requesterType === 'COMMUNITY' ? hostProfileId : null,
        message: dto.message?.trim() || null,
        interestType: dto.interestType || null,
      } as any,
    });

    let requesterName = requesterType === 'BRAND' ? 'A brand' : 'A community';
    if (requesterType === 'BRAND' && brandProfileId) {
      const bp = await this.prisma.brandProfile.findUnique({ where: { id: brandProfileId }, select: { brandName: true } });
      if (bp?.brandName) requesterName = bp.brandName;
    } else if (requesterType === 'COMMUNITY' && hostProfileId) {
      const hp = await this.prisma.hostProfile.findUnique({ where: { id: hostProfileId }, select: { displayName: true } });
      if (hp?.displayName) requesterName = hp.displayName;
    }

    if (space.spaceProfile.userId !== userId) {
      void this.notificationsService
        .create(
          space.spaceProfile.userId,
          'space_interest_requested',
          `${requesterName} is interested in ${typeLabel}`,
          `${requesterName} expressed interest in ${typeLabel.toLowerCase()} with your hub — check your Chats to respond.`,
          { spaceInterestId: interest.id, spaceCommunityProfileId },
        )
        .catch(() => undefined);
    }

    void this.notificationsService
      .create(userId, 'space_interest_confirmed', 'Interest sent!', `${space.name} has been notified of your interest in ${typeLabel.toLowerCase()}.`, {
        spaceInterestId: interest.id,
      })
      .catch(() => undefined);

    return { message: 'Interest recorded', alreadyInterested: false, interestId: interest.id, chatStatus: interest.chatStatus, interestType: (interest as any).interestType ?? null };
  }

  async listMySpaceChats(userId: string, query: ListSpaceChatsQueryDto) {
    const { hostProfileId, brandProfileId, spaceProfileId } = await this.getOwnSpaceRelatedProfiles(userId);
    const role = query.role ?? (spaceProfileId ? 'SPACE' : brandProfileId ? 'BRAND' : hostProfileId ? 'COMMUNITY' : null);
    if (!role) throw new NotFoundException('No brand, community, or space profile found for this account');
    // Guard against a null profile id silently matching Prisma's "is null" semantics and
    // returning someone ELSE's rows (e.g. every brand-side interest has hostProfileId=null) —
    // fail loudly instead of leaking/hiding data when the caller lacks the profile for `role`.
    if (role === 'SPACE' && !spaceProfileId) throw new NotFoundException("You don't have a Space Partner profile on this account");
    if (role === 'BRAND' && !brandProfileId) throw new NotFoundException("You don't have a Brand profile on this account");
    if (role === 'COMMUNITY' && !hostProfileId) throw new NotFoundException("You don't have a Community profile on this account");

    const where: Prisma.SpaceInterestWhereInput = {
      ...(query.status && { chatStatus: query.status }),
      ...(role === 'SPACE'
        ? { spaceCommunityProfile: { spaceProfileId: spaceProfileId! } }
        : role === 'BRAND'
          ? { brandProfileId: brandProfileId! }
          : { hostProfileId: hostProfileId! }),
    };

    const interests = await this.prisma.spaceInterest.findMany({
      where,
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

    const mySenderType: SpaceChatSenderType = role === 'SPACE' ? 'SPACE' : role === 'BRAND' ? 'BRAND' : 'COMMUNITY';

    const threads = await Promise.all(
      interests.map(async (i) => {
        const lastReadAt = role === 'SPACE' ? i.spaceLastReadAt : i.requesterLastReadAt;
        const unreadCount = await this.prisma.spaceChatMessage.count({
          where: {
            spaceInterestId: i.id,
            senderType: { not: mySenderType },
            deletedAt: null,
            ...(lastReadAt && { createdAt: { gt: lastReadAt } }),
          },
        });

        let counterpartName: string;
        let counterpartLogoKey: string | null;
        if (role === 'SPACE') {
          counterpartName = i.requesterType === 'BRAND' ? (i.brandProfile?.brandName ?? 'Brand') : (i.hostProfile?.communityProfile?.name ?? i.hostProfile?.displayName ?? 'Community');
          counterpartLogoKey = i.requesterType === 'BRAND' ? (i.brandProfile?.logoKey ?? null) : (i.hostProfile?.communityProfile?.logoKey ?? null);
        } else {
          counterpartName = i.spaceCommunityProfile.name;
          counterpartLogoKey = i.spaceCommunityProfile.logoKey;
        }

        const lastMsg = i.chatMessages[0];
        return {
          id: i.id,
          spaceCommunityProfileId: i.spaceCommunityProfileId,
          spaceName: i.spaceCommunityProfile?.name ?? null,
          requesterType: i.requesterType,
          // Raw requester ids — lets a caller cross-reference this thread against the reverse
          // (Space -> Community) SpaceHostInterest feature to detect an existing channel.
          hostProfileId: i.hostProfileId,
          brandProfileId: i.brandProfileId,
          chatStatus: i.chatStatus,
          interestType: (i as any).interestType ?? null,
          createdAt: i.createdAt,
          chatAcceptedAt: i.chatAcceptedAt,
          lastMessageAt: i.lastMessageAt,
          lastMessagePreview: lastMsg ? (lastMsg.content || (lastMsg.mediaKey ? '📷 Photo' : '')).slice(0, 120) : (i.message ?? null),
          unreadCount,
          counterpartName,
          counterpartAvatarUrl: counterpartLogoKey ? await this.storageService.getPresignedDownloadUrl(counterpartLogoKey) : null,
        };
      }),
    );

    return threads;
  }

  // Verifies the caller is a participant (the space, or the requesting brand/community) and
  // returns which "hat" they're wearing — mirrors SponsorshipService.getInterestForParticipant.
  private async getSpaceInterestForParticipant(userId: string, interestId: string, preferredRole?: 'BRAND' | 'COMMUNITY' | 'SPACE') {
    const interest = await this.prisma.spaceInterest.findUnique({
      where: { id: interestId },
      include: {
        spaceCommunityProfile: {
          select: { id: true, name: true, logoKey: true, spaceProfileId: true, spaceProfile: { select: { userId: true } } },
        },
        brandProfile: { select: { id: true, userId: true, brandName: true } },
        hostProfile: { select: { id: true, userId: true, displayName: true, communityProfile: { select: { name: true } } } },
      },
    });
    if (!interest) throw new NotFoundException('Chat thread not found');

    let isSpace = interest.spaceCommunityProfile.spaceProfile.userId === userId;
    let isBrand = interest.brandProfile?.userId === userId;
    let isHost = interest.hostProfile?.userId === userId;
    if (!isSpace && !isBrand && !isHost) {
      const [hostProfileIds, brandProfileIds] = await Promise.all([
        this.teamAccessService.getHostProfileIds(userId),
        this.teamAccessService.getBrandProfileIds(userId),
      ]);
      isBrand = !!interest.brandProfileId && brandProfileIds.includes(interest.brandProfileId);
      isHost = !!interest.hostProfileId && hostProfileIds.includes(interest.hostProfileId);
    }
    if (!isSpace && !isBrand && !isHost) throw new ForbiddenException('You do not have access to this chat');

    // Which "hat" is in effect for THIS call. A single account can plausibly own both the space
    // AND the requesting brand/community profile (self-testing, or a real dual-role account) —
    // in that case isSpace/isBrand/isHost can ALL be true at once, so the caller's own stated
    // intent (which dashboard they're acting from) must win over any fixed priority order.
    let effectiveRole: SpaceChatSenderType;
    if (preferredRole === 'SPACE' && isSpace) effectiveRole = SpaceChatSenderType.SPACE;
    else if (preferredRole === 'BRAND' && isBrand) effectiveRole = SpaceChatSenderType.BRAND;
    else if (preferredRole === 'COMMUNITY' && isHost) effectiveRole = SpaceChatSenderType.COMMUNITY;
    else if (isSpace) effectiveRole = SpaceChatSenderType.SPACE;
    else if (isBrand) effectiveRole = SpaceChatSenderType.BRAND;
    else effectiveRole = SpaceChatSenderType.COMMUNITY;

    return { interest, isSpace, isBrand, isHost, senderType: effectiveRole, effectiveRole };
  }

  async listSpaceChatMessages(userId: string, interestId: string, preferredRole?: 'BRAND' | 'COMMUNITY' | 'SPACE') {
    const { interest, senderType } = await this.getSpaceInterestForParticipant(userId, interestId, preferredRole);

    const messages = await this.prisma.spaceChatMessage.findMany({
      where: { spaceInterestId: interest.id },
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
      messages.map(async ({ mediaKey, deletedAt, replyTo, ...m }) => {
        if (deletedAt) return { ...m, content: '', mediaUrl: null, deletedAt, replyTo: this.replyToPreview(replyTo) };
        return {
          ...m,
          deletedAt: null,
          mediaUrl: mediaKey ? await this.storageService.getPresignedDownloadUrl(mediaKey) : null,
          replyTo: this.replyToPreview(replyTo),
        };
      }),
    );

    void this.prisma.spaceInterest
      .update({
        where: { id: interest.id },
        data: senderType === SpaceChatSenderType.SPACE ? { spaceLastReadAt: new Date() } : { requesterLastReadAt: new Date() },
      })
      .catch(() => undefined);

    return { messages: withMediaUrls, chatStatus: interest.chatStatus };
  }

  // Shapes a replied-to message into the small quoted preview returned alongside a reply — shows
  // a placeholder instead of the real content if the original was since deleted.
  private replyToPreview(
    replyTo: { id: string; senderType: SpaceChatSenderType; content: string; mediaKey: string | null; deletedAt: Date | null } | null,
  ) {
    if (!replyTo) return null;
    if (replyTo.deletedAt) {
      return { id: replyTo.id, senderType: replyTo.senderType, content: 'This message was deleted', hasMedia: false };
    }
    return { id: replyTo.id, senderType: replyTo.senderType, content: replyTo.content, hasMedia: !!replyTo.mediaKey };
  }

  async sendSpaceChatMessage(userId: string, interestId: string, dto: SendSpaceChatMessageDto) {
    const { interest, senderType } = await this.getSpaceInterestForParticipant(userId, interestId, dto.asRole);
    if (interest.chatStatus !== 'ACCEPTED') {
      throw new BadRequestException('The space must accept this request before you can chat.');
    }
    if (!dto.content?.trim() && !dto.mediaKey) {
      throw new BadRequestException('Message must have text or an image');
    }

    let replyToRow: { id: string; senderType: SpaceChatSenderType; content: string; mediaKey: string | null; deletedAt: Date | null } | null = null;
    if (dto.replyToId) {
      const original = await this.prisma.spaceChatMessage.findUnique({
        where: { id: dto.replyToId },
        select: { id: true, senderType: true, content: true, mediaKey: true, deletedAt: true, spaceInterestId: true },
      });
      if (!original || original.spaceInterestId !== interest.id) {
        throw new BadRequestException('You can only reply to a message in this chat');
      }
      replyToRow = original;
    }

    // Contact info must stay off-platform — same redaction rule as sponsorship chat.
    const { content, wasRedacted } = dto.content ? redactPersonalInfo(dto.content) : { content: '', wasRedacted: false };

    const message = await this.prisma.spaceChatMessage.create({
      data: { spaceInterestId: interest.id, senderType, senderId: userId, content, mediaKey: dto.mediaKey, replyToId: dto.replyToId },
    });
    await this.prisma.spaceInterest.update({
      where: { id: interest.id },
      data: {
        lastMessageAt: message.createdAt,
        ...(senderType === SpaceChatSenderType.SPACE ? { spaceLastReadAt: message.createdAt } : { requesterLastReadAt: message.createdAt }),
      },
    });

    const recipientUserId =
      senderType === SpaceChatSenderType.SPACE
        ? interest.requesterType === 'BRAND'
          ? interest.brandProfile?.userId
          : interest.hostProfile?.userId
        : interest.spaceCommunityProfile.spaceProfile.userId;

    const senderName =
      senderType === SpaceChatSenderType.SPACE
        ? interest.spaceCommunityProfile.name
        : senderType === SpaceChatSenderType.BRAND
          ? (interest.brandProfile?.brandName ?? 'A brand')
          : (interest.hostProfile?.communityProfile?.name ?? interest.hostProfile?.displayName ?? 'A community');

    const preview = content.trim() ? content.slice(0, 80) : '📷 Sent a photo';
    if (recipientUserId && recipientUserId !== userId) {
      void this.notificationsService
        .create(recipientUserId, 'space_chat_message', senderName, preview, { spaceInterestId: interest.id })
        .catch(() => undefined);
    }

    const mediaUrl = dto.mediaKey ? await this.storageService.getPresignedDownloadUrl(dto.mediaKey) : null;
    return { ...message, mediaUrl, wasRedacted, replyTo: this.replyToPreview(replyToRow) };
  }

  // Space partner accepts a pending request — opens the chat both sides ("Requests" → "Chats").
  async acceptSpaceInterest(userId: string, interestId: string, preferredRole?: 'BRAND' | 'COMMUNITY' | 'SPACE') {
    const { interest, effectiveRole } = await this.getSpaceInterestForParticipant(userId, interestId, preferredRole);
    if (effectiveRole !== 'SPACE') throw new ForbiddenException('Only the space can accept this request');
    if (interest.chatStatus === 'ACCEPTED') return { message: 'Already accepted', chatStatus: interest.chatStatus };

    const updated = await this.prisma.spaceInterest.update({
      where: { id: interestId },
      data: { chatStatus: 'ACCEPTED', chatAcceptedAt: new Date() },
    });

    const recipientUserId = interest.requesterType === 'BRAND' ? interest.brandProfile?.userId : interest.hostProfile?.userId;
    if (recipientUserId && recipientUserId !== userId) {
      void this.notificationsService
        .create(
          recipientUserId,
          'space_interest_accepted',
          'Request accepted!',
          `${interest.spaceCommunityProfile.name} accepted your interest — you can now chat with them.`,
          { spaceInterestId: interestId },
        )
        .catch(() => undefined);
    }

    return { message: 'Request accepted', chatStatus: updated.chatStatus };
  }

  // Space partner declines a pending request — terminal state, no further chat.
  async declineSpaceInterest(userId: string, interestId: string, preferredRole?: 'BRAND' | 'COMMUNITY' | 'SPACE') {
    const { interest, effectiveRole } = await this.getSpaceInterestForParticipant(userId, interestId, preferredRole);
    if (effectiveRole !== 'SPACE') throw new ForbiddenException('Only the space can decline this request');
    if (interest.chatStatus !== 'REQUESTED') {
      throw new BadRequestException('Only a pending request can be declined');
    }

    const updated = await this.prisma.spaceInterest.update({ where: { id: interestId }, data: { chatStatus: 'DECLINED' } });
    return { message: 'Request declined', chatStatus: updated.chatStatus };
  }

  // ── Deal Lock: negotiated final terms, space fills in, counterpart (brand/community) approves ──
  // Mirrors SponsorshipDeal's request/edit/approve shape, minus payment/report (spaces are
  // booked/paid for entirely outside the platform for now).

  async getSpaceDeal(userId: string, interestId: string) {
    const { interest } = await this.getSpaceInterestForParticipant(userId, interestId);
    const deals = await this.prisma.spaceDeal.findMany({
      where: { spaceInterestId: interest.id },
      include: { report: true },
      orderBy: { createdAt: 'desc' },
    });
    const activeDeal = deals.find((d) => d.report?.status !== 'APPROVED') || null;
    return activeDeal ? { ...activeDeal, isBrandDeal: interest.requesterType === 'BRAND' } : null;
  }

  async getPastSpaceDeals(userId: string, interestId: string, preferredRole?: 'BRAND' | 'COMMUNITY' | 'SPACE') {
    const { interest } = await this.getSpaceInterestForParticipant(userId, interestId, preferredRole);
    const deals = await this.prisma.spaceDeal.findMany({
      where: {
        spaceInterestId: interest.id,
        report: { status: 'APPROVED' },
      },
      include: { report: true },
      orderBy: { createdAt: 'desc' },
    });
    const isBrandDeal = interest.requesterType === 'BRAND';
    return Promise.all(
      deals.map(async (d) => {
        if (!d.report) return { ...d, isBrandDeal };
        const proofUrls = await Promise.all(
          (d.report.proofKeys ?? []).filter(Boolean).map(async (key) => {
            try {
              return await this.storageService.getPresignedDownloadUrl(key);
            } catch {
              return '';
            }
          }),
        );
        return { ...d, isBrandDeal, report: { ...d.report, proofUrls } };
      }),
    );
  }

  private recipientForCounterpart(interest: { requesterType: string; brandProfile: { userId: string } | null; hostProfile: { userId: string } | null }) {
    return interest.requesterType === 'BRAND' ? interest.brandProfile?.userId : interest.hostProfile?.userId;
  }

  async createSpaceDeal(userId: string, interestId: string, dto: UpsertSpaceDealDto) {
    const { interest, effectiveRole } = await this.getSpaceInterestForParticipant(userId, interestId, dto.asRole);
    if (effectiveRole !== 'SPACE') throw new ForbiddenException('Only the space can lock in deal terms');
    if (interest.chatStatus !== 'ACCEPTED') throw new BadRequestException('The chat must be accepted before locking a deal');

    const deals = await this.prisma.spaceDeal.findMany({
      where: { spaceInterestId: interest.id },
      include: { report: true },
      orderBy: { createdAt: 'desc' },
    });
    const existing = deals.find((d) => d.report?.status !== 'APPROVED');
    if (existing) throw new BadRequestException('A deal is already active for this chat — edit it instead');

    const deal = await this.prisma.spaceDeal.create({
      data: {
        spaceInterestId: interest.id,
        collaborationType: dto.collaborationType || (interest as any).interestType || 'NAMING_RIGHTS',
        dealData: dto.dealData ?? Prisma.JsonNull,
        projectName: dto.projectName,
        goals: dto.goals ?? Prisma.JsonNull,
        venue: dto.venue || dto.dealData?.cities || interest.spaceCommunityProfile.name || 'Hub Venue',
        time: dto.time,
        targetAudience: dto.targetAudience ?? Prisma.JsonNull,
        startDate: new Date(dto.startDate),
        endDate: dto.endDate ? new Date(dto.endDate) : null,
        sponsorshipAmount: dto.sponsorshipAmount,
        barterElements: dto.barterElements,
        deliverables: dto.deliverables,
        otherTerms: dto.otherTerms,
        additionalNotes: dto.additionalNotes,
        createdById: userId,
      } as any,
    });

    const recipientUserId = this.recipientForCounterpart(interest);
    if (recipientUserId && recipientUserId !== userId) {
      void this.notificationsService
        .create(recipientUserId, 'space_deal_locked', 'Deal terms submitted', `${interest.spaceCommunityProfile.name} submitted deal terms for your review.`, {
          spaceInterestId: interest.id,
        })
        .catch(() => undefined);
    }

    await this.postSpaceDealSystemMessage(interest.id, SpaceChatSenderType.SPACE, userId, 'Space shared a deal proposal for your approval.');

    return deal;
  }

  async updateSpaceDeal(userId: string, interestId: string, dto: UpsertSpaceDealDto) {
    const { interest, effectiveRole } = await this.getSpaceInterestForParticipant(userId, interestId, dto.asRole);
    if (effectiveRole !== 'SPACE') throw new ForbiddenException('Only the space can edit deal terms');

    const deals = await this.prisma.spaceDeal.findMany({
      where: { spaceInterestId: interest.id },
      include: { report: true },
      orderBy: { createdAt: 'desc' },
    });
    const existing = deals.find((d) => d.report?.status !== 'APPROVED');
    if (!existing) throw new NotFoundException('No active deal exists for this chat yet');
    if (existing.status === 'APPROVED') throw new BadRequestException('An approved deal cannot be edited');

    const updated = await this.prisma.spaceDeal.update({
      where: { id: existing.id },
      data: {
        collaborationType: dto.collaborationType ?? (existing as any).collaborationType,
        dealData: dto.dealData ?? (existing as any).dealData ?? Prisma.JsonNull,
        projectName: dto.projectName,
        goals: dto.goals ?? Prisma.JsonNull,
        venue: dto.venue || dto.dealData?.cities || existing.venue || 'Hub Venue',
        time: dto.time,
        targetAudience: dto.targetAudience ?? Prisma.JsonNull,
        startDate: new Date(dto.startDate),
        endDate: dto.endDate ? new Date(dto.endDate) : null,
        sponsorshipAmount: dto.sponsorshipAmount,
        barterElements: dto.barterElements,
        deliverables: dto.deliverables,
        otherTerms: dto.otherTerms,
        additionalNotes: dto.additionalNotes,
        status: 'PENDING_APPROVAL',
        changeRequestNote: null,
      } as any,
    });

    const recipientUserId = this.recipientForCounterpart(interest);
    if (recipientUserId && recipientUserId !== userId) {
      void this.notificationsService
        .create(recipientUserId, 'space_deal_updated', 'Deal terms updated', `${interest.spaceCommunityProfile.name} updated the deal terms — please review again.`, {
          spaceInterestId: interest.id,
        })
        .catch(() => undefined);
    }

    await this.postSpaceDealSystemMessage(interest.id, SpaceChatSenderType.SPACE, userId, 'Space updated the deal proposal.');

    return updated;
  }

  async approveSpaceDeal(userId: string, interestId: string, preferredRole?: 'BRAND' | 'COMMUNITY' | 'SPACE') {
    const { interest, effectiveRole } = await this.getSpaceInterestForParticipant(userId, interestId, preferredRole);
    if (effectiveRole === 'SPACE') throw new ForbiddenException('Only the counterpart can approve the deal');

    const deals = await this.prisma.spaceDeal.findMany({
      where: { spaceInterestId: interest.id },
      include: { report: true },
      orderBy: { createdAt: 'desc' },
    });
    const existing = deals.find((d) => d.report?.status !== 'APPROVED');
    if (!existing) throw new NotFoundException('No active deal exists for this chat yet');

    const isBrandDeal = interest.requesterType === 'BRAND';
    const paymentExpiresAt =
      isBrandDeal && existing.status !== 'APPROVED' ? this.dealPaymentService.computePaymentExpiresAt() : existing.paymentExpiresAt;

    const updated = await this.prisma.spaceDeal.update({
      where: { id: existing.id },
      data: {
        status: 'APPROVED',
        approvedAt: existing.approvedAt ?? new Date(),
        changeRequestNote: null,
        ...(isBrandDeal ? { paymentExpiresAt } : {}),
      },
    });

    if (interest.spaceCommunityProfile.spaceProfile.userId !== userId) {
      void this.notificationsService
        .create(
          interest.spaceCommunityProfile.spaceProfile.userId,
          'space_deal_approved',
          'Deal approved!',
          'The counterpart approved the deal — it is now locked.',
          { spaceInterestId: interest.id },
        )
        .catch(() => undefined);
    }

    await this.postSpaceDealSystemMessage(
      interest.id,
      interest.requesterType === 'BRAND' ? SpaceChatSenderType.BRAND : SpaceChatSenderType.COMMUNITY,
      userId,
      '🔒 The deal is officially locked and confirmed!',
    );

    return { ...updated, isBrandDeal };
  }

  async requestSpaceDealChanges(userId: string, interestId: string, dto: RequestSpaceDealChangesDto) {
    const { interest, effectiveRole } = await this.getSpaceInterestForParticipant(userId, interestId, dto.asRole);
    if (effectiveRole === 'SPACE') throw new ForbiddenException('Only the counterpart can request changes to the deal');

    const deals = await this.prisma.spaceDeal.findMany({
      where: { spaceInterestId: interest.id },
      include: { report: true },
      orderBy: { createdAt: 'desc' },
    });
    const existing = deals.find((d) => d.report?.status !== 'APPROVED');
    if (!existing) throw new NotFoundException('No active deal exists for this chat yet');
    if (existing.status === 'APPROVED') throw new BadRequestException('This deal is already approved');

    const updated = await this.prisma.spaceDeal.update({
      where: { id: existing.id },
      data: { status: 'CHANGES_REQUESTED', changeRequestNote: dto.note ?? null },
    });

    if (interest.spaceCommunityProfile.spaceProfile.userId !== userId) {
      void this.notificationsService
        .create(
          interest.spaceCommunityProfile.spaceProfile.userId,
          'space_deal_changes_requested',
          'Changes requested on the deal',
          dto.note || 'The counterpart requested changes to the deal terms.',
          { spaceInterestId: interest.id },
        )
        .catch(() => undefined);
    }

    const requesterLabel = interest.requesterType === 'BRAND' ? 'Brand' : 'Community';
    const noteSuffix = dto.note?.trim() ? `: "${dto.note.trim()}"` : '.';
    await this.postSpaceDealSystemMessage(
      interest.id,
      interest.requesterType === 'BRAND' ? SpaceChatSenderType.BRAND : SpaceChatSenderType.COMMUNITY,
      userId,
      `${requesterLabel} requested changes to the deal${noteSuffix}`,
    );

    return updated;
  }

  // Posts an automated narrative message about the deal/report lifecycle — mirrors
  // SponsorshipService.postDealSystemMessage, rendered distinctly (centered/muted) by clients.
  private async postSpaceDealSystemMessage(interestId: string, senderType: SpaceChatSenderType, senderId: string, content: string) {
    const message = await this.prisma.spaceChatMessage.create({
      data: { spaceInterestId: interestId, senderType, senderId, content, messageType: ChatMessageType.SYSTEM },
    });
    await this.prisma.spaceInterest
      .update({
        where: { id: interestId },
        data: {
          lastMessageAt: message.createdAt,
          ...(senderType === SpaceChatSenderType.SPACE ? { spaceLastReadAt: message.createdAt } : { requesterLastReadAt: message.createdAt }),
        },
      })
      .catch(() => undefined);
    return message;
  }

  // ── Submit Report: space reports on completed deliverables once the deal is locked ──────

  async getSpaceDealReport(userId: string, interestId: string, preferredRole?: 'BRAND' | 'COMMUNITY' | 'SPACE', dealId?: string) {
    const { interest } = await this.getSpaceInterestForParticipant(userId, interestId, preferredRole);
    let deal: any;
    if (dealId) {
      deal = await this.prisma.spaceDeal.findFirst({ where: { id: dealId, spaceInterestId: interest.id } });
    } else {
      const deals = await this.prisma.spaceDeal.findMany({
        where: { spaceInterestId: interest.id },
        include: { report: true },
        orderBy: { createdAt: 'desc' },
      });
      deal = deals.find((d) => d.report?.status !== 'APPROVED') || deals[0] || null;
    }
    if (!deal) throw new NotFoundException('No deal found for this chat');

    const report = await this.prisma.spaceDealReport.findUnique({ where: { spaceDealId: deal.id } });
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

  async upsertSpaceDealReport(userId: string, interestId: string, dto: UpsertSpaceDealReportDto, dealId?: string) {
    const { interest, effectiveRole } = await this.getSpaceInterestForParticipant(userId, interestId, dto.asRole);

    let deal: any;
    if (dealId) {
      deal = await this.prisma.spaceDeal.findFirst({ where: { id: dealId, spaceInterestId: interest.id } });
    } else {
      const deals = await this.prisma.spaceDeal.findMany({
        where: { spaceInterestId: interest.id },
        include: { report: true },
        orderBy: { createdAt: 'desc' },
      });
      deal = deals.find((d) => d.report?.status !== 'APPROVED');
    }
    if (!deal) throw new NotFoundException('No active deal found for this chat');
    if (deal.status !== 'APPROVED') {
      throw new BadRequestException('The deal must be locked and approved before submitting a report');
    }

    const existingReport = await this.prisma.spaceDealReport.findUnique({ where: { spaceDealId: deal.id } });
    const isSpace = effectiveRole === SpaceChatSenderType.SPACE;
    // Counterpart can only approve/request-revision on an already-submitted report, not create one.
    if (!isSpace && !existingReport) {
      throw new ForbiddenException('Only the space can submit the deliverables report');
    }

    let parsedSummaryStatus: string | undefined;
    if (dto.summary) {
      try {
        parsedSummaryStatus = JSON.parse(dto.summary)?.status;
      } catch {
        /* not JSON — fall back to dto.status */
      }
    }

    const explicitStatus = dto.status || parsedSummaryStatus;
    const isCounterpartReviewAction = explicitStatus === 'APPROVED' || explicitStatus === 'REVISION_REQUESTED';

    const finalStatus = isCounterpartReviewAction && !isSpace ? explicitStatus : (explicitStatus ?? 'PENDING');
    const finalRevisionNote = finalStatus === 'REVISION_REQUESTED' ? (dto.revisionNote ?? dto.notes ?? null) : null;

    const report = await this.prisma.spaceDealReport.upsert({
      where: { spaceDealId: deal.id },
      create: {
        spaceDealId: deal.id,
        projectName: dto.projectName ?? 'Project',
        eventDate: dto.eventDate ?? '',
        endDate: dto.endDate ?? null,
        venue: dto.venue ?? '',
        time: dto.time,
        guestCount: dto.guestCount,
        ageRange: dto.ageRange,
        deliverables: dto.deliverables ?? [],
        videoLinks: dto.videoLinks ?? [],
        socialLinks: dto.socialLinks ?? [],
        status: finalStatus,
        revisionNote: finalRevisionNote,
        summary: dto.summary,
        reportData: dto.reportData ?? Prisma.JsonNull,
        proofKeys: dto.proofKeys ?? [],
        notes: dto.notes,
        submittedById: userId,
      } as any,
      update: {
        projectName: dto.projectName ?? 'Project',
        eventDate: dto.eventDate ?? '',
        endDate: dto.endDate ?? null,
        venue: dto.venue ?? '',
        time: dto.time,
        guestCount: dto.guestCount,
        ageRange: dto.ageRange,
        deliverables: dto.deliverables ?? [],
        videoLinks: dto.videoLinks ?? [],
        socialLinks: dto.socialLinks ?? [],
        status: finalStatus,
        revisionNote: finalRevisionNote,
        summary: dto.summary,
        reportData: dto.reportData ?? Prisma.JsonNull,
        proofKeys: dto.proofKeys ?? [],
        notes: dto.notes,
        submittedById: userId,
      } as any,
    });

    const requesterUserId = interest.requesterType === 'BRAND' ? interest.brandProfile?.userId : interest.hostProfile?.userId;
    const spaceUserId = interest.spaceCommunityProfile.spaceProfile.userId;
    const spaceName = interest.spaceCommunityProfile.name;
    const requesterName =
      interest.requesterType === 'BRAND'
        ? (interest.brandProfile?.brandName ?? 'The brand')
        : (interest.hostProfile?.communityProfile?.name ?? interest.hostProfile?.displayName ?? 'The community');

    if (finalStatus === 'PENDING') {
      await this.postSpaceDealSystemMessage(
        interest.id,
        SpaceChatSenderType.SPACE,
        userId,
        existingReport
          ? '📋 The deliverables report was updated and resubmitted for review.'
          : '📋 The deliverables report was submitted for review.',
      );

      if (requesterUserId && requesterUserId !== userId) {
        void this.notificationsService
          .create(requesterUserId, 'space_deal_report_submitted', spaceName, 'Submitted the deliverables report for your locked deal', {
            spaceInterestId: interest.id,
          })
          .catch(() => undefined);
      }
    } else {
      const counterpartStatus = finalStatus === 'APPROVED' ? 'approved' : 'requested changes to';
      await this.postSpaceDealSystemMessage(
        interest.id,
        interest.requesterType === 'BRAND' ? SpaceChatSenderType.BRAND : SpaceChatSenderType.COMMUNITY,
        userId,
        finalStatus === 'APPROVED'
          ? '✅ Congratulations! The deal is officially completed and closed!'
          : `⚠️ Revision was requested on the deliverables report${finalRevisionNote?.trim() ? `: "${finalRevisionNote.trim()}"` : '.'}`,
      );

      if (spaceUserId && spaceUserId !== userId) {
        void this.notificationsService
          .create(
            spaceUserId,
            'space_deal_report_reviewed',
            requesterName,
            `${counterpartStatus === 'approved' ? 'Approved' : 'Requested changes to'} your deliverables report`,
            { spaceInterestId: interest.id },
          )
          .catch(() => undefined);
      }
    }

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

  private async resolveSpaceDealForPayment(interestId: string, dealId?: string) {
    if (dealId) {
      const deal = await this.prisma.spaceDeal.findFirst({ where: { id: dealId, spaceInterestId: interestId } });
      if (!deal) throw new NotFoundException('Deal not found for this chat');
      return deal;
    }
    const deals = await this.prisma.spaceDeal.findMany({
      where: { spaceInterestId: interestId },
      include: { report: true },
      orderBy: { createdAt: 'desc' },
    });
    const active = deals.find((d) => d.report?.status !== 'APPROVED') || deals[0];
    if (!active) throw new NotFoundException('No deal exists yet for this chat');
    return active;
  }

  async initiateSpaceDealPayment(userId: string, interestId: string, dealId?: string) {
    const { interest, effectiveRole } = await this.getSpaceInterestForParticipant(userId, interestId, 'BRAND');
    if (effectiveRole !== SpaceChatSenderType.BRAND || interest.requesterType !== 'BRAND') {
      throw new ForbiddenException('Only the brand can pay for this deal');
    }

    const deal = await this.resolveSpaceDealForPayment(interest.id, dealId);
    const { orderResponse, breakdownToPersist } = await this.dealPaymentService.prepareRazorpayOrder(deal);
    if (breakdownToPersist) {
      await this.prisma.spaceDeal.update({
        where: { id: deal.id },
        data: breakdownToPersist,
      });
    }
    return orderResponse;
  }

  async verifySpaceDealPayment(userId: string, interestId: string, dto: VerifySponsorshipDealPaymentDto, dealId?: string) {
    const { interest, effectiveRole } = await this.getSpaceInterestForParticipant(userId, interestId, 'BRAND');
    if (effectiveRole !== SpaceChatSenderType.BRAND || interest.requesterType !== 'BRAND') {
      throw new ForbiddenException('Only the brand can pay for this deal');
    }

    const deal = await this.resolveSpaceDealForPayment(interest.id, dealId);
    if (deal.paymentStatus === 'PAID') return { ...deal, isBrandDeal: true };

    this.dealPaymentService.verifySignatureOrThrow(deal, dto);

    const updated = await this.prisma.spaceDeal.update({
      where: { id: deal.id },
      data: {
        paymentStatus: 'PAID',
        paymentMode: 'ONLINE',
        razorpayPaymentId: dto.razorpayPaymentId,
        paidAt: new Date(),
      },
    });

    const paidAmount = Number(deal.totalAmount ?? deal.sponsorshipAmount);
    const brandName = interest.brandProfile?.brandName ?? 'The brand';
    await this.postSpaceDealSystemMessage(
      interest.id,
      SpaceChatSenderType.BRAND,
      userId,
      `${brandName} paid ₹${paidAmount.toLocaleString('en-IN')} for the deal.`,
    );

    const spaceUserId = interest.spaceCommunityProfile?.spaceProfile?.userId;
    if (spaceUserId && spaceUserId !== userId) {
      void this.notificationsService
        .create(
          spaceUserId,
          'space_deal_paid',
          brandName,
          `💳 Paid ₹${paidAmount.toLocaleString('en-IN')} for the deal: ${deal.projectName}`,
          { spaceInterestId: interest.id },
        )
        .catch(() => undefined);
    }

    return { ...updated, isBrandDeal: true };
  }

  async getSpaceDealInvoiceUrl(userId: string, interestId: string, dealId?: string) {
    const { interest } = await this.getSpaceInterestForParticipant(userId, interestId);
    const deal = await this.resolveSpaceDealForPayment(interest.id, dealId);
    if (deal.paymentStatus !== 'PAID') {
      throw new NotFoundException('No paid deal found for this chat');
    }
    let key = deal.invoicePdfKey;
    if (!key) {
      key = await this.dealPaymentService.renderAndUploadInvoicePdf({
        storageKeyPrefix: 'space-deals',
        dealId: deal.id,
        brandName: interest.brandProfile?.brandName ?? 'Brand',
        partnerLabel: 'Community Hub',
        partnerName: interest.spaceCommunityProfile.name ?? 'Community Hub',
        projectName: deal.projectName,
        sponsorshipAmount: deal.sponsorshipAmount,
        transactionFeeAmount: deal.transactionFeeAmount,
        taxAmount: deal.taxAmount,
        totalAmount: deal.totalAmount,
        paidAt: deal.paidAt ?? deal.updatedAt,
        paymentMode: deal.paymentMode,
        razorpayPaymentId: deal.razorpayPaymentId,
      });
      await this.prisma.spaceDeal.update({ where: { id: deal.id }, data: { invoicePdfKey: key } });
    }
    const url = await this.dealPaymentService.getPresignedInvoiceUrl(key);
    return { url };
  }
}
