import { ApiPropertyOptional } from '@nestjs/swagger';
import { OrderStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsEnum, IsIn, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

export class ListTicketedEventOrdersQueryDto {
  @ApiPropertyOptional({
    description: 'Filter by CommunityEventEligibility UUID, or "UNATTRIBUTED" for direct orders without a community',
  })
  @IsOptional()
  @IsString()
  community?: string;

  @ApiPropertyOptional({
    description: 'Alias for community filter (CommunityEventEligibility UUID or "UNATTRIBUTED")',
  })
  @IsOptional()
  @IsString()
  eligibilityId?: string;

  @ApiPropertyOptional({ enum: OrderStatus, description: 'Filter by order status' })
  @IsOptional()
  @IsEnum(OrderStatus)
  status?: OrderStatus;

  @ApiPropertyOptional({ enum: ['json', 'csv'], default: 'json', description: 'Response format' })
  @IsOptional()
  @IsIn(['json', 'csv'])
  format?: 'json' | 'csv';

  @ApiPropertyOptional({ default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;
}
