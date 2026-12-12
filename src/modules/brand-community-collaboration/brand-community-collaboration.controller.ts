import { Body, Controller, Get, Param, Post, Query, Request, UseGuards, Patch, Delete, HttpCode, HttpStatus } from '@nestjs/common'
import { CommunityCollaborationStatus } from '@prisma/client'
import { FirebaseAuthGuard } from '../../common/guards/firebase-auth.guard'
import { CreateCollaborationMessageDto } from '../community-collaboration/dto/create-collaboration-message.dto'
import { MarkBrandCommunityInterestDto } from './dto/mark-brand-community-interest.dto'
import { BrandCommunityCollaborationService } from './brand-community-collaboration.service'
import { VerifySponsorshipDealPaymentDto } from '../sponsorship/dto/verify-sponsorship-deal-payment.dto'

@Controller('brand-community-collaboration')
@UseGuards(FirebaseAuthGuard)
export class BrandCommunityCollaborationController {
  constructor(private readonly service: BrandCommunityCollaborationService) {}

  @Get('communities')
  listCommunities() { return this.service.listCommunities() }

  @Post('interest/:targetCommunityId')
  async markInterest(
    @Param('targetCommunityId') targetCommunityId: string,
    @Body() dto: MarkBrandCommunityInterestDto,
    @Request() req: any,
  ) {
    const identity = await this.service.getIdentityByFirebaseUid(req.user.uid)
    return this.service.markInterest(targetCommunityId, identity.id, dto)
  }

  @Get('chats')
  async getChats(@Request() req: any, @Query('status') status?: CommunityCollaborationStatus, @Query('asRole') asRole?: 'BRAND' | 'COMMUNITY') {
    const identity = await this.service.getIdentityByFirebaseUid(req.user.uid)
    return this.service.getChats(identity.id, status, asRole)
  }

  @Get('chats/:interestId/messages')
  async getMessages(@Param('interestId') interestId: string, @Request() req: any, @Query('asRole') asRole?: 'BRAND' | 'COMMUNITY') {
    const identity = await this.service.getIdentityByFirebaseUid(req.user.uid)
    return this.service.getMessages(interestId, identity.id, asRole)
  }

  @Post('chats/:interestId/accept')
  async accept(@Param('interestId') interestId: string, @Request() req: any, @Query('asRole') asRole?: 'BRAND' | 'COMMUNITY') {
    const identity = await this.service.getIdentityByFirebaseUid(req.user.uid)
    return this.service.accept(interestId, identity.id, asRole)
  }

  @Post('chats/:interestId/decline')
  async decline(@Param('interestId') interestId: string, @Request() req: any, @Query('asRole') asRole?: 'BRAND' | 'COMMUNITY') {
    const identity = await this.service.getIdentityByFirebaseUid(req.user.uid)
    return this.service.decline(interestId, identity.id, asRole)
  }

  @Post('chats/:interestId/messages')
  async sendMessage(@Param('interestId') interestId: string, @Body() dto: CreateCollaborationMessageDto, @Request() req: any, @Query('asRole') asRole?: 'BRAND' | 'COMMUNITY') {
    const identity = await this.service.getIdentityByFirebaseUid(req.user.uid)
    return this.service.sendMessage(interestId, identity.id, dto, asRole)
  }

  @Patch('chats/:interestId/messages/:messageId')
  async editMessage(@Param('interestId') interestId: string, @Param('messageId') messageId: string, @Body() dto: CreateCollaborationMessageDto, @Request() req: any, @Query('asRole') asRole?: 'BRAND' | 'COMMUNITY') {
    const identity = await this.service.getIdentityByFirebaseUid(req.user.uid)
    return this.service.editMessage(interestId, identity.id, messageId, dto, asRole)
  }

  @Delete('chats/:interestId/messages/:messageId')
  @HttpCode(HttpStatus.OK)
  async deleteMessage(@Param('interestId') interestId: string, @Param('messageId') messageId: string, @Request() req: any, @Query('asRole') asRole?: 'BRAND' | 'COMMUNITY') {
    const identity = await this.service.getIdentityByFirebaseUid(req.user.uid)
    return this.service.deleteMessage(interestId, identity.id, messageId, asRole)
  }

  @Get('chats/:interestId/deal')
  async getDeal(@Param('interestId') interestId: string, @Request() req: any, @Query('asRole') asRole?: 'BRAND' | 'COMMUNITY') {
    const identity = await this.service.getIdentityByFirebaseUid(req.user.uid)
    return this.service.getDeal(interestId, identity.id, asRole)
  }

  @Get('chats/:interestId/deals/archive')
  async getPastDeals(@Param('interestId') interestId: string, @Request() req: any, @Query('asRole') asRole?: 'BRAND' | 'COMMUNITY') {
    const identity = await this.service.getIdentityByFirebaseUid(req.user.uid)
    return this.service.getPastDeals(interestId, identity.id, asRole)
  }

  @Post('chats/:interestId/deal')
  async lockDeal(
    @Param('interestId') interestId: string,
    @Body() dto: any,
    @Request() req: any,
    @Query('asRole') asRole?: 'BRAND' | 'COMMUNITY',
  ) {
    const identity = await this.service.getIdentityByFirebaseUid(req.user.uid)
    return this.service.lockDeal(interestId, identity.id, dto, asRole)
  }

  @Post('chats/:interestId/deal/approve')
  async approveDeal(
    @Param('interestId') interestId: string,
    @Request() req: any,
    @Query('asRole') asRole?: 'BRAND' | 'COMMUNITY',
  ) {
    const identity = await this.service.getIdentityByFirebaseUid(req.user.uid)
    return this.service.approveDeal(interestId, identity.id, asRole)
  }

  @Post('chats/:interestId/deal/request-changes')
  async requestDealChanges(
    @Param('interestId') interestId: string,
    @Body() body: { note?: string },
    @Request() req: any,
    @Query('asRole') asRole?: 'BRAND' | 'COMMUNITY',
  ) {
    const identity = await this.service.getIdentityByFirebaseUid(req.user.uid)
    return this.service.requestDealChanges(interestId, identity.id, body.note, asRole)
  }

  @Post('chats/:interestId/deal/report')
  async submitDealReport(
    @Param('interestId') interestId: string,
    @Body() dto: any,
    @Request() req: any,
    @Query('asRole') asRole?: 'BRAND' | 'COMMUNITY',
  ) {
    const identity = await this.service.getIdentityByFirebaseUid(req.user.uid)
    return this.service.submitDealReport(interestId, identity.id, dto, asRole)
  }

  @Post('chats/:interestId/deal/payment/initiate')
  async initiateDealPayment(
    @Param('interestId') interestId: string,
    @Request() req: any,
    @Query('dealId') dealId?: string,
  ) {
    const identity = await this.service.getIdentityByFirebaseUid(req.user.uid)
    return this.service.initiateDealPayment(interestId, identity.id, dealId)
  }

  @Post('chats/:interestId/deal/payment/verify')
  async verifyDealPayment(
    @Param('interestId') interestId: string,
    @Body() dto: VerifySponsorshipDealPaymentDto,
    @Request() req: any,
    @Query('dealId') dealId?: string,
  ) {
    const identity = await this.service.getIdentityByFirebaseUid(req.user.uid)
    return this.service.verifyDealPayment(interestId, identity.id, dto, dealId)
  }

  @Get('chats/:interestId/deal/invoice')
  async getDealInvoiceUrl(
    @Param('interestId') interestId: string,
    @Request() req: any,
    @Query('asRole') asRole?: 'BRAND' | 'COMMUNITY',
    @Query('dealId') dealId?: string,
  ) {
    const identity = await this.service.getIdentityByFirebaseUid(req.user.uid)
    return this.service.getDealInvoiceUrl(interestId, identity.id, asRole, dealId)
  }
}
