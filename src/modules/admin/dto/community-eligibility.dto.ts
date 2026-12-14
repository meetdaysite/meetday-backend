import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsUUID,
  Min,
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
}

export class UpdateEventEligibilityDto {
  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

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
