import {
  IsDateString,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  MinLength,
  registerDecorator,
  ValidateIf,
  ValidationArguments,
  ValidationOptions,
} from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { DiscountType } from '@prisma/client';

function MaxIfPercentage(validationOptions?: ValidationOptions) {
  return (object: object, propertyName: string) => {
    registerDecorator({
      name: 'maxIfPercentage',
      target: (object as any).constructor,
      propertyName,
      options: {
        message: 'discountValue must not exceed 100 when discountType is PERCENTAGE',
        ...validationOptions,
      },
      validator: {
        validate(value: unknown, args: ValidationArguments) {
          const obj = args.object as { discountType?: DiscountType };
          if (obj.discountType === DiscountType.PERCENTAGE) {
            return typeof value === 'number' && value <= 100;
          }
          return true;
        },
      },
    });
  };
}

export class UpdateCouponDto {
  @ApiPropertyOptional({ example: 'SUMMER20', description: 'Editable only if the coupon has zero redemptions/orders' })
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(30)
  @Matches(/^[A-Z0-9_-]+$/, { message: 'code must be uppercase alphanumeric (A-Z, 0-9, _ -)' })
  code?: string;

  @ApiPropertyOptional({ example: 'Updated description', nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  description?: string | null;

  @ApiPropertyOptional({ enum: DiscountType })
  @IsOptional()
  @IsEnum(DiscountType)
  discountType?: DiscountType;

  @ApiPropertyOptional({ example: 30 })
  @IsOptional()
  @IsNumber()
  @Min(0.01)
  @MaxIfPercentage()
  discountValue?: number;

  @ApiPropertyOptional({ example: 500, nullable: true, description: 'New total redemption cap. Must not be below current usageCount.' })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1)
  maxUsages?: number | null;

  @ApiPropertyOptional({ example: 1, nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1)
  maxUsagesPerUser?: number | null;

  @ApiPropertyOptional({ example: 500, nullable: true, description: 'Minimum order subtotal (₹) required to apply this coupon.' })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsNumber()
  @Min(0)
  minOrderValue?: number | null;

  @ApiPropertyOptional({ example: 200, nullable: true, description: 'Absolute cap on the discount amount (₹).' })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsNumber()
  @Min(0.01)
  maxDiscountAmount?: number | null;

  @ApiPropertyOptional({ example: '2026-04-14T00:00:00.000Z', nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsDateString()
  validFrom?: string | null;

  @ApiPropertyOptional({ example: '2027-12-31T23:59:59.000Z', nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsDateString()
  validUntil?: string | null;
}
