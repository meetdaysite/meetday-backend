import { BadRequestException, Injectable, NotFoundException, Optional, UnauthorizedException, ForbiddenException } from '@nestjs/common'
import { CommunityCollaborationStatus } from '@prisma/client'
import { PrismaService } from '../../prisma/prisma.service'
import { StorageService } from '../../common/storage/storage.service'
import { CreateCollaborationMessageDto } from '../community-collaboration/dto/create-collaboration-message.dto'
import { MarkBrandCommunityInterestDto } from './dto/mark-brand-community-interest.dto'
import { NotificationsService } from '../notifications/notifications.service'
import { redactPersonalInfo } from '../../common/utils/redact-personal-info.util'
import { DealPaymentService } from '../../common/deal-payment/deal-payment.service'
import { VerifySponsorshipDealPaymentDto } from '../sponsorship/dto/verify-sponsorship-deal-payment.dto'

@Injectable()
export class BrandCommunityCollaborationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly dealPaymentService?: DealPaymentService,
  ) {}

  async getIdentityByFirebaseUid(firebaseUid: string) {
    const user = await this.prisma.user.findUnique({ where: { firebaseUid }, select: { id: true } })
    if (!user) throw new UnauthorizedException('User not found')
    return user
  }

  async getIdentity(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        brandProfile: { select: { id: true, brandName: true, logoKey: true } },
        hostProfile: { select: { communityProfile: { select: { id: true, name: true, logoKey: true } } } },
        hostTeamMemberships: {
          where: { status: 'ACTIVE' },
          select: { hostProfile: { select: { communityProfile: { select: { id: true, name: true, logoKey: true } } } } },
        },
      },
    })
    if (!user) throw new UnauthorizedException('User not found')
    return {
      user,
      brand: user.brandProfile,
      community: user.hostProfile?.communityProfile || user.hostTeamMemberships[0]?.hostProfile.communityProfile || null,
    }
  }

  async listCommunities() {
    const profiles = await this.prisma.hostCommunityProfile.findMany({
      where: { approvalStatus: 'APPROVED', isHidden: false },
      select: { id: true, hostProfileId: true, name: true, logoKey: true, size: true, about: true },
      orderBy: { updatedAt: 'desc' },
    })
    return {
      communities: await Promise.all(profiles.map(async (profile) => ({
        ...profile,
        logoUrl: profile.logoKey ? await this.storage.getPresignedDownloadUrl(profile.logoKey) : null,
      }))),
      total: profiles.length,
    }
  }

  async markInterest(targetCommunityId: string, brandUserId: string, dto?: MarkBrandCommunityInterestDto) {
    const { brand } = await this.getIdentity(brandUserId)
    if (!brand) throw new UnauthorizedException('Brand profile required')
    const target = await this.prisma.hostCommunityProfile.findFirst({
      where: { OR: [{ id: targetCommunityId }, { hostProfileId: targetCommunityId }], approvalStatus: 'APPROVED', isHidden: false },
    })
    if (!target) throw new NotFoundException('Community not found')
    const existing = await this.prisma.brandCommunityCollaborationInterest.findUnique({
      where: { requesterBrandId_targetCommunityId: { requesterBrandId: brand.id, targetCommunityId: target.id } },
    })
    const domain = dto?.domain || 'SPONSORSHIP'

    if (existing) {
      if (dto?.domain && existing.interestDomain !== dto.domain) {
        await this.prisma.brandCommunityCollaborationInterest.update({
          where: { id: existing.id },
          data: { interestDomain: dto.domain },
        })
      }
      return {
        message: 'Collaboration request already exists',
        alreadyInterested: true,
        interestId: existing.id,
        chatStatus: existing.chatStatus,
        interestDomain: dto?.domain || existing.interestDomain || 'SPONSORSHIP',
      }
    }

    const interest = await this.prisma.brandCommunityCollaborationInterest.create({
      data: {
        requesterBrandId: brand.id,
        targetCommunityId: target.id,
        interestDomain: domain,
      },
    })

    const communityRecipientUserIds = await this.getCommunityMemberUserIds(target.id)
    const uniqueRecipientUserIds = [...new Set(communityRecipientUserIds.filter((recipientUserId) => recipientUserId !== brandUserId))]

    const domainLabels: Record<string, string> = {
      SPONSORSHIP: 'Sponsorship',
      BRANDED_CONTENT: 'Branded Content',
      SAMPLING: 'Sampling',
    }
    const domainLabel = domainLabels[domain] || 'Collaboration'

    await Promise.all(uniqueRecipientUserIds.map((recipientUserId) => this.notifications.create(
      recipientUserId,
      'brand_community_chat_message',
      `${brand.brandName} is interested in ${domainLabel}`,
      `Tap to view the ${domainLabel.toLowerCase()} request from ${brand.brandName}`,
      { brandCommunityInterestId: interest.id, interestId: interest.id, collaborationType: 'BRAND_COMMUNITY' },
    )))

    return {
      message: 'Collaboration request sent',
      alreadyInterested: false,
      interestId: interest.id,
      chatStatus: interest.chatStatus,
      interestDomain: domain,
    }
  }

  private async findForUser(interestId: string, userId: string, preferredRole?: 'BRAND' | 'COMMUNITY') {
    const { brand, community } = await this.getIdentity(userId)
    const interest = await this.prisma.brandCommunityCollaborationInterest.findUnique({
      where: { id: interestId },
      include: { requesterBrand: true, targetCommunity: { include: { hostProfile: true } } },
    })
    if (!interest) throw new NotFoundException('Collaboration chat not found')
    const isBrand = preferredRole === 'COMMUNITY'
      ? false
      : preferredRole === 'BRAND'
        ? !!brand && interest.requesterBrandId === brand.id
        : !!brand && interest.requesterBrandId === brand.id
    const isCommunity = !!community && interest.targetCommunityId === community.id
    if (!isBrand && !isCommunity) throw new UnauthorizedException('You are not part of this chat')
    return { interest, isBrand }
  }

  private async formatThread(interest: any, isBrand: boolean) {
    const counterpartName = isBrand ? interest.targetCommunity.name : interest.requesterBrand.brandName
    const logoKey = isBrand ? interest.targetCommunity.logoKey : interest.requesterBrand.logoKey
    const messages = interest.chatMessages || []
    const last = messages[0]
    const lastReadAt = isBrand ? interest.requesterLastReadAt : interest.targetLastReadAt
    const unreadCount = await this.prisma.brandCommunityCollaborationMessage.count({
      where: {
        collaborationId: interest.id,
        deletedAt: null,
        senderType: isBrand ? 'TARGET' : 'REQUESTER',
        ...(lastReadAt ? { createdAt: { gt: lastReadAt } } : {}),
      },
    })
    return {
      id: interest.id,
      collaborationType: 'BRAND_COMMUNITY',
      requesterBrandId: interest.requesterBrandId,
      targetCommunityId: interest.targetCommunityId,
      mySenderType: isBrand ? 'REQUESTER' : 'TARGET',
      direction: isBrand ? 'OUTGOING' : 'INCOMING',
      counterpartName,
      counterpartAvatarUrl: logoKey ? await this.storage.getPresignedDownloadUrl(logoKey) : null,
      chatStatus: interest.chatStatus,
      interestDomain: interest.interestDomain || 'SPONSORSHIP',
      lastMessagePreview: last ? last.content || (last.mediaKey ? '📎 Attachment' : '') : null,
      lastMessageAt: interest.lastMessageAt,
      createdAt: interest.createdAt,
      unreadCount,
    }
  }

  private async getBrandMemberUserIds(brandProfileId: string): Promise<string[]> {
    const brand = await this.prisma.brandProfile.findUnique({
      where: { id: brandProfileId },
      select: { userId: true, teamMembers: { where: { status: 'ACTIVE', userId: { not: null } }, select: { userId: true } } },
    })

    return [
      brand?.userId,
      ...(brand?.teamMembers ?? []).map((member) => member.userId),
    ].filter((id): id is string => Boolean(id))
  }

  private async getCommunityMemberUserIds(communityProfileId: string): Promise<string[]> {
    const community = await this.prisma.hostCommunityProfile.findUnique({
      where: { id: communityProfileId },
      select: { hostProfileId: true },
    })

    const host = community?.hostProfileId
      ? await this.prisma.hostProfile.findUnique({
        where: { id: community.hostProfileId },
        select: { userId: true, teamMembers: { where: { status: 'ACTIVE', userId: { not: null } }, select: { userId: true } } },
      })
      : null

    return [
      host?.userId,
      ...(host?.teamMembers ?? []).map((member) => member.userId),
    ].filter((id): id is string => Boolean(id))
  }

  private async getParticipantUserIds(interest: any): Promise<string[]> {
    const [brandUserIds, hostUserIds] = await Promise.all([
      this.getBrandMemberUserIds(interest.requesterBrandId),
      this.getCommunityMemberUserIds(interest.targetCommunityId),
    ])

    return [...new Set([...brandUserIds, ...hostUserIds])]
  }

  async getChats(userId: string, status?: CommunityCollaborationStatus, preferredRole?: 'BRAND' | 'COMMUNITY') {
    const { brand, community } = await this.getIdentity(userId)
    if (!brand && !community) throw new UnauthorizedException('Brand or Community profile required')
    const where: any = { ...(status ? { chatStatus: status } : {}) }
    const actingAsBrand = preferredRole === 'BRAND' ? !!brand : preferredRole === 'COMMUNITY' ? false : !!brand
    where[actingAsBrand ? 'requesterBrandId' : 'targetCommunityId'] = actingAsBrand ? brand!.id : community!.id
    const interests = await this.prisma.brandCommunityCollaborationInterest.findMany({
      where,
      include: { requesterBrand: true, targetCommunity: true, chatMessages: { where: { deletedAt: null }, orderBy: { createdAt: 'desc' }, take: 1 } },
      orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
    })
    return Promise.all(interests.map((interest) => this.formatThread(interest, actingAsBrand)))
  }

  async getMessages(interestId: string, userId: string, preferredRole?: 'BRAND' | 'COMMUNITY') {
    const { interest, isBrand } = await this.findForUser(interestId, userId, preferredRole)
    const messages = await this.prisma.brandCommunityCollaborationMessage.findMany({
      where: { collaborationId: interestId },
      orderBy: { createdAt: 'asc' },
      include: { sender: { select: { id: true, firstName: true, lastName: true, avatarUrl: true } } },
    })
    await this.prisma.brandCommunityCollaborationInterest.update({ where: { id: interestId }, data: isBrand ? { requesterLastReadAt: new Date() } : { targetLastReadAt: new Date() } })
    await this.notifications.markAllReadForThread(userId, interestId)
    return {
      messages: await Promise.all(messages.map(async (message) => ({ ...message, mediaUrl: message.mediaKey ? await this.storage.getPresignedDownloadUrl(message.mediaKey) : null }))),
      chatStatus: interest.chatStatus,
      mySenderType: isBrand ? 'REQUESTER' : 'TARGET',
      counterpartName: isBrand ? interest.targetCommunity.name : interest.requesterBrand.brandName,
      counterpartAvatarUrl: isBrand ? null : interest.requesterBrand.logoKey ? await this.storage.getPresignedDownloadUrl(interest.requesterBrand.logoKey) : null,
    }
  }

  async accept(interestId: string, userId: string, preferredRole?: 'BRAND' | 'COMMUNITY') {
    const { interest, isBrand } = await this.findForUser(interestId, userId, preferredRole)
    if (isBrand) throw new BadRequestException('Only the community can accept this request')
    const updated = await this.prisma.brandCommunityCollaborationInterest.update({ where: { id: interest.id }, data: { chatStatus: 'ACCEPTED', chatAcceptedAt: new Date() } })

    const brandRecipientUserIds = await this.getBrandMemberUserIds(interest.requesterBrandId)
    const uniqueRecipientUserIds = [...new Set(brandRecipientUserIds.filter((recipientUserId) => recipientUserId !== userId))]
    await Promise.all(uniqueRecipientUserIds.map((recipientUserId) => this.notifications.create(
      recipientUserId,
      'brand_community_chat_message',
      `${interest.targetCommunity.name} accepted your collaboration request`,
      `Your collaboration request with ${interest.targetCommunity.name} is now active.`,
      { brandCommunityInterestId: interest.id, interestId: interest.id, collaborationType: 'BRAND_COMMUNITY' },
    )))

    return { message: 'Collaboration request accepted', chatStatus: updated.chatStatus }
  }

  async decline(interestId: string, userId: string, preferredRole?: 'BRAND' | 'COMMUNITY') {
    const { interest, isBrand } = await this.findForUser(interestId, userId, preferredRole)
    if (isBrand) throw new BadRequestException('Only the community can decline this request')
    const updated = await this.prisma.brandCommunityCollaborationInterest.update({ where: { id: interest.id }, data: { chatStatus: 'DECLINED' } })

    const brandRecipientUserIds = await this.getBrandMemberUserIds(interest.requesterBrandId)
    const uniqueRecipientUserIds = [...new Set(brandRecipientUserIds.filter((recipientUserId) => recipientUserId !== userId))]
    await Promise.all(uniqueRecipientUserIds.map((recipientUserId) => this.notifications.create(
      recipientUserId,
      'brand_community_chat_message',
      `${interest.targetCommunity.name} declined your collaboration request`,
      `Your collaboration request with ${interest.targetCommunity.name} was not accepted.`,
      { brandCommunityInterestId: interest.id, interestId: interest.id, collaborationType: 'BRAND_COMMUNITY' },
    )))

    return { message: 'Collaboration request declined', chatStatus: updated.chatStatus }
  }

  async sendMessage(interestId: string, userId: string, dto: CreateCollaborationMessageDto, preferredRole?: 'BRAND' | 'COMMUNITY') {
    if (!dto.content?.trim() && !dto.mediaKey) throw new BadRequestException('Message must have text or an image')
    const { interest, isBrand } = await this.findForUser(interestId, userId, preferredRole)
    if (interest.chatStatus !== 'ACCEPTED') throw new BadRequestException('Accept the request before sending messages')
    const message = await this.prisma.brandCommunityCollaborationMessage.create({
      data: { collaborationId: interest.id, senderType: isBrand ? 'REQUESTER' : 'TARGET', senderId: userId, content: dto.content?.trim() ?? '', mediaKey: dto.mediaKey },
      include: { sender: { select: { id: true, firstName: true, lastName: true, avatarUrl: true } } },
    })
    await this.prisma.brandCommunityCollaborationInterest.update({ where: { id: interest.id }, data: { lastMessageAt: message.createdAt } })

    const participantUserIds = await this.getParticipantUserIds(interest)
    const recipientUserIds = participantUserIds.filter((participantId) => participantId !== userId)
    await Promise.all(recipientUserIds.map((recipientUserId) => this.notifications.create(
      recipientUserId,
      'brand_community_chat_message',
      isBrand ? `${interest.requesterBrand.brandName} sent a message` : `${interest.targetCommunity.name} sent a message`,
      message.content || 'Sent an attachment',
      { brandCommunityInterestId: interest.id, interestId: interest.id, collaborationType: 'BRAND_COMMUNITY' },
    )))
    return { ...message, mediaUrl: message.mediaKey ? await this.storage.getPresignedDownloadUrl(message.mediaKey) : null }
  }

  async editMessage(
    interestId: string,
    userId: string,
    messageId: string,
    dto: CreateCollaborationMessageDto,
    preferredRole?: 'BRAND' | 'COMMUNITY',
  ) {
    const { interest } = await this.findForUser(interestId, userId, preferredRole)
    const message = await this.prisma.brandCommunityCollaborationMessage.findUnique({
      where: { id: messageId },
    })

    if (!message || message.collaborationId !== interestId) {
      throw new NotFoundException('Message not found')
    }

    if (message.senderId !== userId) {
      throw new ForbiddenException('You can only edit your own messages')
    }

    if (message.deletedAt) {
      throw new BadRequestException('Cannot edit a deleted message')
    }

    const { content, wasRedacted } = redactPersonalInfo(dto.content)
    const updated = await this.prisma.brandCommunityCollaborationMessage.update({
      where: { id: messageId },
      data: { content, editedAt: new Date() },
      include: { sender: { select: { id: true, firstName: true, lastName: true, avatarUrl: true } } },
    })

    const mediaUrl = message.mediaKey ? await this.storage.getPresignedDownloadUrl(message.mediaKey) : null
    return { ...updated, mediaUrl, wasRedacted }
  }

  async deleteMessage(
    interestId: string,
    userId: string,
    messageId: string,
    preferredRole?: 'BRAND' | 'COMMUNITY',
  ) {
    const { interest } = await this.findForUser(interestId, userId, preferredRole)
    const message = await this.prisma.brandCommunityCollaborationMessage.findUnique({
      where: { id: messageId },
    })

    if (!message || message.collaborationId !== interestId) {
      throw new NotFoundException('Message not found')
    }

    if (message.senderId !== userId) {
      throw new ForbiddenException('You can only delete your own messages')
    }

    if (message.deletedAt) {
      return { message: 'Already deleted', deleted: true }
    }

    await this.prisma.brandCommunityCollaborationMessage.update({
      where: { id: messageId },
      data: { deletedAt: new Date() },
    })

    return { message: 'Message deleted', deleted: true }
  }

  // ─── Deal & Report Flow ──────────────────────────────────────────────────

  private async attachProofUrls<T>(dealOrReport: T): Promise<T> {
    if (!dealOrReport) return dealOrReport
    const report = (dealOrReport as any).report !== undefined ? (dealOrReport as any).report : dealOrReport
    if (!report || !Array.isArray(report.mediaKeys)) return dealOrReport

    const proofUrls = await Promise.all(
      (report.mediaKeys as string[]).filter(Boolean).map(async (key) => {
        try {
          return await this.storage.getPresignedDownloadUrl(key)
        } catch {
          return ''
        }
      }),
    )

    if ((dealOrReport as any).report !== undefined) {
      return {
        ...dealOrReport,
        report: {
          ...report,
          proofUrls,
        },
      }
    }
    return {
      ...dealOrReport,
      proofUrls,
    }
  }

  async getDeal(interestId: string, userId: string, preferredRole?: 'BRAND' | 'COMMUNITY') {
    await this.findForUser(interestId, userId, preferredRole)
    const deals = await this.prisma.brandCommunityCollaborationDeal.findMany({
      where: { collaborationInterestId: interestId },
      include: { report: true },
      orderBy: { createdAt: 'desc' },
    })
    const activeDeal = deals.find((d) => d.report?.status !== 'APPROVED') || null
    return this.attachProofUrls(activeDeal)
  }

  async getPastDeals(interestId: string, userId: string, preferredRole?: 'BRAND' | 'COMMUNITY') {
    await this.findForUser(interestId, userId, preferredRole)
    const deals = await this.prisma.brandCommunityCollaborationDeal.findMany({
      where: {
        collaborationInterestId: interestId,
        report: { status: 'APPROVED' },
      },
      include: { report: true },
      orderBy: { createdAt: 'desc' },
    })
    return Promise.all(deals.map((d) => this.attachProofUrls(d)))
  }

  async lockDeal(
    interestId: string,
    userId: string,
    dto: any,
    preferredRole?: 'BRAND' | 'COMMUNITY',
  ) {
    const { interest, isBrand } = await this.findForUser(interestId, userId, preferredRole)
    if (isBrand) {
      throw new ForbiddenException('Only the community can lock a deal')
    }
    if (interest.chatStatus !== 'ACCEPTED') {
      throw new BadRequestException('The chat must be accepted before locking a deal')
    }

    const domain = (dto.collaborationType || interest.interestDomain || 'SPONSORSHIP').toUpperCase()
    const domainLabels: Record<string, string> = {
      SPONSORSHIP: 'Sponsorship',
      BRANDED_CONTENT: 'Branded Content',
      SAMPLING: 'Sampling',
    }
    const domainLabel = domainLabels[domain] || domain

    const deals = await this.prisma.brandCommunityCollaborationDeal.findMany({
      where: { collaborationInterestId: interestId },
      include: { report: true },
      orderBy: { createdAt: 'desc' },
    })
    const existing = deals.find((d) => d.report?.status !== 'APPROVED') || null

    const defaultProjectName = dto.projectName?.trim() || `${domainLabel} Deal`;
    const defaultVenue = dto.venue?.trim() || (domain === 'BRANDED_CONTENT' ? 'Online / Content' : 'TBD');

    let deal
    if (existing) {
      if (existing.status === 'APPROVED') {
        throw new BadRequestException('This deal is already approved and locked')
      }
      deal = await this.prisma.brandCommunityCollaborationDeal.update({
        where: { id: existing.id },
        data: {
          collaborationType: domain,
          projectName: defaultProjectName,
          startDate: new Date(dto.startDate),
          endDate: dto.endDate ? new Date(dto.endDate) : null,
          time: dto.time,
          sponsorshipCategory: dto.sponsorshipCategory,
          sponsorshipAmount: dto.sponsorshipAmount ?? 0,
          venue: defaultVenue,
          barterElements: dto.barterElements,
          deliverables: dto.deliverables,
          otherTerms: dto.otherTerms,
          additionalNotes: dto.additionalNotes,
          dealData: dto.dealData ?? existing.dealData,
          status: 'PENDING_APPROVAL',
          version: existing.version + 1,
          changeRequestNote: null,
        },
        include: { report: true },
      })
    } else {
      deal = await this.prisma.brandCommunityCollaborationDeal.create({
        data: {
          collaborationInterestId: interest.id,
          collaborationType: domain,
          projectName: defaultProjectName,
          startDate: new Date(dto.startDate),
          endDate: dto.endDate ? new Date(dto.endDate) : null,
          time: dto.time,
          sponsorshipCategory: dto.sponsorshipCategory,
          sponsorshipAmount: dto.sponsorshipAmount ?? 0,
          venue: defaultVenue,
          barterElements: dto.barterElements,
          deliverables: dto.deliverables,
          otherTerms: dto.otherTerms,
          additionalNotes: dto.additionalNotes,
          dealData: dto.dealData,
          createdById: userId,
          status: 'PENDING_APPROVAL',
        },
        include: { report: true },
      })
    }

    // Keep interest domain in sync
    await this.prisma.brandCommunityCollaborationInterest.update({
      where: { id: interest.id },
      data: { interestDomain: domain },
    })

    // Post system message into chat
    await this.prisma.brandCommunityCollaborationMessage.create({
      data: {
        collaborationId: interest.id,
        senderType: 'TARGET',
        senderId: userId,
        messageType: 'SYSTEM' as any,
        content: '📄 A new deal proposal was shared for approval.',
      },
    })

    const brandUserIds = await this.getBrandMemberUserIds(interest.requesterBrandId)
    await Promise.all(
      brandUserIds.map((uid) =>
        this.notifications.create(
          uid,
          'brand_community_chat_message',
          `Deal proposal: ${dto.projectName}`,
          `The community shared a ${domainLabel.toLowerCase()} deal for your approval.`,
          { brandCommunityInterestId: interest.id, interestId: interest.id, collaborationType: 'BRAND_COMMUNITY' },
        ),
      ),
    )

    return this.attachProofUrls(deal)
  }

  async approveDeal(interestId: string, userId: string, preferredRole?: 'BRAND' | 'COMMUNITY') {
    const { interest, isBrand } = await this.findForUser(interestId, userId, preferredRole)
    if (!isBrand) {
      throw new ForbiddenException('Only the brand can approve the deal')
    }

    const deals = await this.prisma.brandCommunityCollaborationDeal.findMany({
      where: { collaborationInterestId: interestId },
      include: { report: true },
      orderBy: { createdAt: 'desc' },
    })
    const deal = deals.find((d) => d.report?.status !== 'APPROVED')
    if (!deal) throw new NotFoundException('No active deal found for this chat')
    if (deal.status === 'APPROVED') return this.attachProofUrls(deal)

    const paymentExpiresAt = this.dealPaymentService
      ? this.dealPaymentService.computePaymentExpiresAt()
      : new Date(Date.now() + 3 * 24 * 60 * 60 * 1000)

    const updated = await this.prisma.brandCommunityCollaborationDeal.update({
      where: { id: deal.id },
      data: {
        status: 'APPROVED',
        approvedAt: new Date(),
        paymentExpiresAt,
        changeRequestNote: null,
      },
      include: { report: true },
    })

    await this.prisma.brandCommunityCollaborationMessage.create({
      data: {
        collaborationId: interest.id,
        senderType: 'REQUESTER',
        senderId: userId,
        messageType: 'SYSTEM' as any,
        content: '🔒 The deal is officially locked and confirmed!',
      },
    })

    const hostUserIds = await this.getCommunityMemberUserIds(interest.targetCommunityId)
    await Promise.all(
      hostUserIds.map((uid) =>
        this.notifications.create(
          uid,
          'brand_community_chat_message',
          `Deal Approved: ${deal.projectName}`,
          'The brand has approved and locked the deal terms.',
          { brandCommunityInterestId: interest.id, interestId: interest.id, collaborationType: 'BRAND_COMMUNITY' },
        ),
      ),
    )

    return this.attachProofUrls(updated)
  }

  async requestDealChanges(
    interestId: string,
    userId: string,
    note?: string,
    preferredRole?: 'BRAND' | 'COMMUNITY',
  ) {
    const { interest, isBrand } = await this.findForUser(interestId, userId, preferredRole)
    if (!isBrand) {
      throw new ForbiddenException('Only the brand can request changes to the deal')
    }

    const deals = await this.prisma.brandCommunityCollaborationDeal.findMany({
      where: { collaborationInterestId: interestId },
      include: { report: true },
      orderBy: { createdAt: 'desc' },
    })
    const deal = deals.find((d) => d.report?.status !== 'APPROVED')
    if (!deal) throw new NotFoundException('No active deal found for this chat')
    if (deal.status === 'APPROVED') {
      throw new BadRequestException('This deal is already approved')
    }

    const updated = await this.prisma.brandCommunityCollaborationDeal.update({
      where: { id: deal.id },
      data: {
        status: 'CHANGES_REQUESTED',
        changeRequestNote: note?.trim() || null,
      },
      include: { report: true },
    })

    const noteSuffix = note?.trim() ? ` Note: "${note.trim()}"` : ''
    await this.prisma.brandCommunityCollaborationMessage.create({
      data: {
        collaborationId: interest.id,
        senderType: 'REQUESTER',
        senderId: userId,
        messageType: 'SYSTEM' as any,
        content: `⚠️ Changes were requested on the deal.${noteSuffix}`,
      },
    })

    const hostUserIds = await this.getCommunityMemberUserIds(interest.targetCommunityId)
    await Promise.all(
      hostUserIds.map((uid) =>
        this.notifications.create(
          uid,
          'brand_community_chat_message',
          `Changes Requested: ${deal.projectName}`,
          note?.trim() ? `Note: ${note.trim()}` : 'The brand requested changes to the deal.',
          { brandCommunityInterestId: interest.id, interestId: interest.id, collaborationType: 'BRAND_COMMUNITY' },
        ),
      ),
    )

    return this.attachProofUrls(updated)
  }

  async submitDealReport(
    interestId: string,
    userId: string,
    dto: any,
    preferredRole?: 'BRAND' | 'COMMUNITY',
  ) {
    const { interest, isBrand } = await this.findForUser(interestId, userId, preferredRole)
    const isReviewAction = dto.status === 'APPROVED' || dto.status === 'REVISION_REQUESTED'

    if (isBrand && !isReviewAction) {
      throw new ForbiddenException('Only the community can submit the deliverables report')
    }

    const deals = await this.prisma.brandCommunityCollaborationDeal.findMany({
      where: { collaborationInterestId: interestId },
      include: { report: true },
      orderBy: { createdAt: 'desc' },
    })
    const deal = deals.find((d) => d.report?.status !== 'APPROVED')
    if (!deal) throw new NotFoundException('No active deal found')
    if (deal.status !== 'APPROVED') {
      throw new BadRequestException('The deal must be approved before submitting a report')
    }
    if (deal.report && deal.report.status === 'APPROVED') {
      throw new BadRequestException('This deliverables report has already been approved and cannot be resubmitted.')
    }

    const nextStatus = isBrand ? (dto.status ?? 'PENDING') : 'PENDING'
    const nextRevisionNote = isBrand && dto.status === 'REVISION_REQUESTED' ? (dto.revisionNote ?? null) : null

    let report
    if (deal.report) {
      report = await this.prisma.brandCommunityCollaborationDealReport.update({
        where: { id: deal.report.id },
        data: {
          projectName: dto.projectName || deal.projectName,
          eventDate: dto.eventDate || deal.startDate.toISOString().slice(0, 10),
          venue: dto.venue || deal.venue,
          time: dto.time || deal.time,
          guestCount: dto.guestCount,
          ageRange: dto.ageRange,
          deliverables: dto.deliverables ?? deal.report.deliverables,
          videoLinks: dto.videoLinks ?? deal.report.videoLinks,
          socialLinks: dto.socialLinks ?? deal.report.socialLinks,
          mediaKeys: dto.mediaKeys ?? deal.report.mediaKeys,
          summary: dto.summary ?? deal.report.summary,
          reportData: dto.reportData ?? deal.report.reportData,
          status: nextStatus,
          revisionNote: nextRevisionNote,
        },
      })
    } else {
      report = await this.prisma.brandCommunityCollaborationDealReport.create({
        data: {
          dealId: deal.id,
          projectName: dto.projectName || deal.projectName,
          eventDate: dto.eventDate || deal.startDate.toISOString().slice(0, 10),
          venue: dto.venue || deal.venue,
          time: dto.time || deal.time,
          guestCount: dto.guestCount,
          ageRange: dto.ageRange,
          deliverables: dto.deliverables ?? [],
          videoLinks: dto.videoLinks ?? [],
          socialLinks: dto.socialLinks ?? [],
          mediaKeys: dto.mediaKeys ?? [],
          summary: dto.summary,
          reportData: dto.reportData,
          status: nextStatus,
          revisionNote: nextRevisionNote,
        },
      })
    }

    if (isBrand) {
      const isApproved = nextStatus === 'APPROVED'
      await this.prisma.brandCommunityCollaborationMessage.create({
        data: {
          collaborationId: interest.id,
          senderType: 'REQUESTER',
          senderId: userId,
          messageType: 'SYSTEM' as any,
          content: isApproved
            ? `🎉 The brand approved the deliverables report! Deal completed and moved to archive.`
            : `⚠️ The brand requested changes on the deliverables report: "${nextRevisionNote || 'Please review deliverables'}"`,
        },
      })
      const communityUserId = interest.targetCommunity?.hostProfile?.userId
      if (communityUserId) {
        await this.notifications.create(
          communityUserId,
          'brand_community_chat_message',
          isApproved ? 'Report Approved' : 'Report Revision Requested',
          isApproved
            ? 'The brand approved your deliverables report. Deal completed and moved to archive!'
            : `The brand requested changes: ${nextRevisionNote || 'Please review.'}`,
          { brandCommunityInterestId: interest.id, interestId: interest.id, collaborationType: 'BRAND_COMMUNITY' },
        )
      }
    } else {
      await this.prisma.brandCommunityCollaborationMessage.create({
        data: {
          collaborationId: interest.id,
          senderType: 'TARGET',
          senderId: userId,
          messageType: 'SYSTEM' as any,
          content: `📋 The deliverables report was submitted for review.`,
        },
      })

      const brandUserIds = await this.getBrandMemberUserIds(interest.requesterBrandId)
      await Promise.all(
        brandUserIds.map((uid) =>
          this.notifications.create(
            uid,
            'brand_community_chat_message',
            `Report Submitted: ${deal.projectName}`,
            'The community has submitted the deliverables report.',
            { brandCommunityInterestId: interest.id, interestId: interest.id, collaborationType: 'BRAND_COMMUNITY' },
          ),
        ),
      )
    }

    return this.attachProofUrls(report)
  }

  private async resolveDealForPayment(interestId: string, dealId?: string) {
    if (dealId) {
      const deal = await this.prisma.brandCommunityCollaborationDeal.findFirst({
        where: { id: dealId, collaborationInterestId: interestId },
        include: { report: true },
      })
      if (!deal) throw new NotFoundException('Deal not found for this chat')
      return deal
    }
    const deals = await this.prisma.brandCommunityCollaborationDeal.findMany({
      where: { collaborationInterestId: interestId },
      include: { report: true },
      orderBy: { createdAt: 'desc' },
    })
    const active = deals.find((d) => d.report?.status !== 'APPROVED') || deals[0]
    if (!active) throw new NotFoundException('No active deal found for this chat')
    return active
  }

  async initiateDealPayment(interestId: string, userId: string, dealId?: string) {
    if (!this.dealPaymentService) throw new BadRequestException('Payment service is not configured')
    const { interest, isBrand } = await this.findForUser(interestId, userId, 'BRAND')
    if (!isBrand) throw new ForbiddenException('Only the brand can pay for this deal')

    const deal = await this.resolveDealForPayment(interest.id, dealId)
    const { orderResponse, breakdownToPersist } = await this.dealPaymentService.prepareRazorpayOrder(deal)
    if (breakdownToPersist) {
      await this.prisma.brandCommunityCollaborationDeal.update({
        where: { id: deal.id },
        data: breakdownToPersist,
      })
    }
    return orderResponse
  }

  async verifyDealPayment(
    interestId: string,
    userId: string,
    dto: VerifySponsorshipDealPaymentDto,
    dealId?: string,
  ) {
    if (!this.dealPaymentService) throw new BadRequestException('Payment service is not configured')
    const { interest, isBrand } = await this.findForUser(interestId, userId, 'BRAND')
    if (!isBrand) throw new ForbiddenException('Only the brand can pay for this deal')

    const deal = await this.resolveDealForPayment(interest.id, dealId)
    if (deal.paymentStatus === 'PAID') return this.attachProofUrls(deal)

    this.dealPaymentService.verifySignatureOrThrow(deal, dto)

    const updated = await this.prisma.brandCommunityCollaborationDeal.update({
      where: { id: deal.id },
      data: {
        paymentStatus: 'PAID',
        paymentMode: 'ONLINE',
        razorpayPaymentId: dto.razorpayPaymentId,
        paidAt: new Date(),
      },
      include: { report: true },
    })

    const paidAmount = Number(deal.totalAmount ?? deal.sponsorshipAmount)
    const brandName = interest.requesterBrand?.brandName ?? 'The brand'
    await this.prisma.brandCommunityCollaborationMessage.create({
      data: {
        collaborationId: interest.id,
        senderType: 'REQUESTER',
        senderId: userId,
        messageType: 'SYSTEM' as any,
        content: `💳 ${brandName} paid ₹${paidAmount.toLocaleString('en-IN')} for the deal.`,
      },
    })

    const hostUserIds = await this.getCommunityMemberUserIds(interest.targetCommunityId)
    await Promise.all(
      hostUserIds.map((uid) =>
        this.notifications.create(
          uid,
          'brand_community_chat_message',
          `${brandName} paid ₹${paidAmount.toLocaleString('en-IN')}`,
          `Payment completed for deal: ${deal.projectName}`,
          { brandCommunityInterestId: interest.id, interestId: interest.id, collaborationType: 'BRAND_COMMUNITY' },
        ),
      ),
    )

    return this.attachProofUrls(updated)
  }

  async getDealInvoiceUrl(
    interestId: string,
    userId: string,
    preferredRole?: 'BRAND' | 'COMMUNITY',
    dealId?: string,
  ) {
    if (!this.dealPaymentService) throw new BadRequestException('Payment service is not configured')
    const { interest } = await this.findForUser(interestId, userId, preferredRole)
    const deal = await this.resolveDealForPayment(interest.id, dealId)
    if (deal.paymentStatus !== 'PAID') {
      throw new NotFoundException('No paid deal found for this chat')
    }
    let key = deal.invoicePdfKey
    if (!key) {
      key = await this.dealPaymentService.renderAndUploadInvoicePdf({
        storageKeyPrefix: 'brand-community-deals',
        dealId: deal.id,
        brandName: interest.requesterBrand?.brandName ?? 'Brand',
        partnerLabel: 'Community',
        partnerName: interest.targetCommunity?.name ?? 'Community',
        projectName: deal.projectName,
        sponsorshipAmount: deal.sponsorshipAmount,
        transactionFeeAmount: deal.transactionFeeAmount,
        taxAmount: deal.taxAmount,
        totalAmount: deal.totalAmount,
        paidAt: deal.paidAt ?? deal.updatedAt,
        paymentMode: deal.paymentMode,
        razorpayPaymentId: deal.razorpayPaymentId,
      })
      await this.prisma.brandCommunityCollaborationDeal.update({
        where: { id: deal.id },
        data: { invoicePdfKey: key },
      })
    }
    const url = await this.dealPaymentService.getPresignedInvoiceUrl(key)
    return { url }
  }
}
