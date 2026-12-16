import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CommunityTierCapInputDto {
  @ApiProperty({ example: 'tier-uuid-1234', description: 'EventTicket UUID' })
  @IsUUID('4')
  ticketId: string;

  @ApiProperty({
    example: 25,
    nullable: true,
    description: 'Max tickets allocated for this category (0 to restrict, null for unlimited)',
  })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsInt()
  @Min(0)
  maxTickets: number | null;
}

export class AddEventEligibilityDto {
  @ApiProperty({ type: [String], description: 'HostProfile IDs to grant eligibility' })
  @IsArray()
  @ArrayMinSize(1)
  @IsUUID('4', { each: true })
  hostProfileIds: string[];

  @ApiPropertyOptional({ example: 100, description: 'Optional legacy max tickets cap for each newly added community' })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1)
  maxTickets?: number | null;

  @ApiPropertyOptional({
    type: [CommunityTierCapInputDto],
    description: 'Per-ticket-category cap configuration applied to each newly added community',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CommunityTierCapInputDto)
  tierCaps?: CommunityTierCapInputDto[];

  @ApiPropertyOptional({
    example: { 'host-profile-uuid': 'CAMPUS26' },
    description: 'Optional map of hostProfileId -> custom community code (3-32 chars, A-Z, 0-9, -, _). Auto-generated if omitted.',
  })
  @IsOptional()
  @IsObject()
  customCodes?: Record<string, string>;
}

export class UpdateEventEligibilityDto {
  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ example: 'CAMPUS26', description: 'Manual community access code (3-32 chars, A-Z, 0-9, -, _)' })
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(32)
  @Matches(/^[A-Za-z0-9_-]+$/, {
    message: 'Community code must contain only letters, numbers, hyphens, or underscores',
  })
  communityCode?: string;

  @ApiPropertyOptional({ example: 150, nullable: true, description: 'Legacy max tickets cap (null for unlimited); cannot be below soldCount' })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1)
  maxTickets?: number | null;

  @ApiPropertyOptional({
    type: [CommunityTierCapInputDto],
    description: 'Per-ticket-category cap updates for this community',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CommunityTierCapInputDto)
  tierCaps?: CommunityTierCapInputDto[];
}

export class SetCouponCommunitiesDto {
  @ApiProperty({ type: [String], description: 'HostProfile IDs linked to this coupon (replaces existing links)' })
  @IsArray()
  @IsUUID('4', { each: true })
  hostProfileIds: string[];
}
