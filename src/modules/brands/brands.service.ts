import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import { UpdateBrandProfileDto } from './dto/update-brand-profile.dto';
import { TeamAccessService } from '../../common/team-access/team-access.service';

const BRAND_PROFILE_SELECT = {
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
  updatedAt: true,
  categories: { select: { category: { select: { id: true, name: true } } } },
} as const;

function isProfileComplete(brandProfile: {
  brandName: string;
  socialLinks: unknown;
  categories: unknown[];
}): boolean {
  const links = (brandProfile.socialLinks ?? {}) as Record<string, string | undefined>;
  const hasSocialLink = Object.values(links).some((v) => !!v);
  return !!brandProfile.brandName && brandProfile.categories.length > 0 && hasSocialLink;
}

@Injectable()
export class BrandsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storageService: StorageService,
    private readonly teamAccessService: TeamAccessService,
  ) {}

  async getMe(userId: string) {
    const brandProfileId = await this.teamAccessService.resolveBrandProfileId(userId);
    const [user, brandProfile] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, email: true, phone: true, firstName: true, lastName: true, createdAt: true },
      }),
      this.prisma.brandProfile.findUnique({ where: { id: brandProfileId }, select: BRAND_PROFILE_SELECT }),
    ]);
    if (!user) throw new NotFoundException('User not found');
    if (!brandProfile) throw new NotFoundException('Brand profile not found');

    const { categories, logoKey, ...brandRest } = brandProfile;
    return {
      ...user,
      ...brandRest,
      logoUrl: logoKey ? await this.storageService.getPresignedDownloadUrl(logoKey) : null,
      categories: categories.map((c) => c.category),
      isProfileComplete: isProfileComplete({ ...brandProfile, categories }),
    };
  }

  async updateProfile(userId: string, dto: UpdateBrandProfileDto) {
    const profileId = await this.teamAccessService.resolveBrandProfileId(userId);
    const profile = await this.prisma.brandProfile.findUnique({ where: { id: profileId }, select: { id: true } });
    if (!profile) throw new NotFoundException('Brand profile not found');

    if (dto.categoryIds !== undefined) {
      const validCategories = await this.prisma.category.findMany({
        where: { id: { in: dto.categoryIds } },
        select: { id: true },
      });
      if (validCategories.length !== dto.categoryIds.length) {
        throw new BadRequestException('One or more categoryIds are invalid');
      }

      await this.prisma.$transaction([
        this.prisma.brandExperienceCategory.deleteMany({ where: { brandProfileId: profile.id } }),
        this.prisma.brandExperienceCategory.createMany({
          data: dto.categoryIds.map((categoryId) => ({ brandProfileId: profile.id, categoryId })),
        }),
      ]);
    }

    await this.prisma.brandProfile.update({
      where: { id: profile.id },
      data: {
        ...(dto.brandName !== undefined && { brandName: dto.brandName }),
        ...(dto.socialLinks !== undefined && {
          socialLinks: JSON.parse(JSON.stringify(dto.socialLinks)),
        }),
        ...(dto.workEmail !== undefined && { workEmail: dto.workEmail }),
        ...(dto.contactPhone !== undefined && { contactPhone: dto.contactPhone }),
        ...(dto.logoKey !== undefined && { logoKey: dto.logoKey }),
        ...(dto.companyType !== undefined && { companyType: dto.companyType }),
        ...(dto.aboutCompany !== undefined && { aboutCompany: dto.aboutCompany }),
        ...(dto.industry !== undefined && { industry: dto.industry }),
        approvalStatus: 'PENDING',
      },
    });

    return this.getMe(userId);
  }

  async listTeamMembers(userId: string) {
    const brandProfileId = await this.teamAccessService.resolveBrandProfileId(userId);
    return this.teamAccessService.listBrandTeamMembers(brandProfileId, userId);
  }

  async inviteTeamMember(userId: string, email: string) {
    const brandProfileId = await this.teamAccessService.resolveBrandProfileId(userId);
    const allowed = await this.teamAccessService.canManageBrandMembers(brandProfileId, userId);
    if (!allowed) throw new ForbiddenException('You do not have permission to add members');
    return this.teamAccessService.inviteBrandTeamMember(brandProfileId, email, userId);
  }

  async removeTeamMember(userId: string, memberId: string) {
    const brandProfileId = await this.teamAccessService.resolveBrandProfileId(userId);
    const allowed = await this.teamAccessService.canManageBrandMembers(brandProfileId, userId);
    if (!allowed) throw new ForbiddenException('You do not have permission to remove members');
    return this.teamAccessService.removeBrandTeamMember(brandProfileId, memberId);
  }

  async setMemberPermission(userId: string, memberId: string, canManageMembers: boolean) {
    const brandProfileId = await this.teamAccessService.resolveBrandProfileId(userId);
    return this.teamAccessService.setBrandMemberPermission(brandProfileId, userId, memberId, canManageMembers);
  }

  async listCompleteBrands() {
    const profiles = await this.prisma.brandProfile.findMany({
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
        updatedAt: true,
        categories: { select: { category: { select: { id: true, name: true } } } },
      },
      orderBy: { updatedAt: 'desc' },
    });

    const completeProfiles = await Promise.all(
      profiles.map(async ({ categories, socialLinks, logoKey, ...rest }) => {
        const links = (socialLinks ?? {}) as Record<string, string | undefined>;
        const hasSocialLink = Object.values(links).some((v) => !!v);
        const brandCategories = categories.map((c) => c.category);
        const isComplete = !!rest.brandName && brandCategories.length > 0 && hasSocialLink;
        if (!isComplete) return null;

        const logoUrl = logoKey
          ? await this.storageService.getPresignedDownloadUrl(logoKey).catch(() => null)
          : null;

        return {
          ...rest,
          socialLinks,
          logoKey,
          logoUrl,
          categories: brandCategories,
          isProfileComplete: true,
        };
      }),
    );

    const brands = completeProfiles.filter((b): b is NonNullable<typeof b> => b !== null);
    return { brands, total: brands.length };
  }
}
