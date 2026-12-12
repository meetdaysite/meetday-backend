import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsUUID,
  Min,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class AddEventEligibilityDto {
  @ApiProperty({ type: [String], description: 'HostProfile IDs to grant eligibility' })
  @IsArray()
  @ArrayMinSize(1)
  @IsUUID('4', { each: true })
  hostProfileIds: string[];

  @ApiPropertyOptional({ example: 100, description: 'Optional max tickets cap for each newly added community' })
  @IsOptional()
  @IsInt()
  @Min(1)
  maxTickets?: number | null;
}

export class UpdateEventEligibilityDto {
  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ example: 150, nullable: true, description: 'Max tickets cap (null for unlimited); cannot be below soldCount' })
  @IsOptional()
  @IsInt()
  @Min(1)
  maxTickets?: number | null;
}

export class SetCouponCommunitiesDto {
  @ApiProperty({ type: [String], description: 'HostProfile IDs linked to this coupon (replaces existing links)' })
  @IsArray()
  @IsUUID('4', { each: true })
  hostProfileIds: string[];
}
