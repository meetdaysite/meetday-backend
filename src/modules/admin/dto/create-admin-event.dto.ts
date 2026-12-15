import {
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsInt,
  IsNotEmpty,
  IsNumber,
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
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateAdminEventTicketDto {
  @ApiProperty({ example: 'General Admission', maxLength: 100 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name: string;

  @ApiProperty({ example: 499, minimum: 0 })
  @IsNumber()
  @Min(0)
  price: number;

  @ApiProperty({ example: 100, minimum: 1 })
  @IsInt()
  @Min(1)
  totalCapacity: number;

  @ApiPropertyOptional({ example: 'Includes entry + welcome drink', maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}

export class CreateAdminEventDto {
  @ApiProperty({ example: 'Indie Music Night', maxLength: 200 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title: string;

  @ApiPropertyOptional({ example: 'An evening of live indie performances.' })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty({ example: '2026-12-20T00:00:00.000Z' })
  @IsDateString()
  eventDate: string;

  @ApiPropertyOptional({ example: '2026-12-21T00:00:00.000Z' })
  @IsOptional()
  @IsDateString()
  endDate?: string;

  @ApiProperty({ example: '6:00 PM' })
  @IsString()
  @IsNotEmpty()
  startTime: string;

  @ApiProperty({ example: '10:00 PM' })
  @IsString()
  @IsNotEmpty()
  endTime: string;

  @ApiProperty({ example: 'AntiSocial Lower Parel', maxLength: 200 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  venueName: string;

  @ApiPropertyOptional({ example: 'Mathuradas Mill Compound, Lower Parel, Mumbai', maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  fullAddress?: string;

  @ApiProperty({ example: 'Mumbai', maxLength: 100 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  city: string;

  @ApiPropertyOptional({ example: 19.0022 })
  @IsOptional()
  @IsNumber()
  latitude?: number;

  @ApiPropertyOptional({ example: 72.8286 })
  @IsOptional()
  @IsNumber()
  longitude?: number;

  @ApiProperty({
    example: 'indie-music-night',
    description: 'Lowercase letters, digits, hyphens only (3-40 chars)',
  })
  @IsString()
  @MinLength(3)
  @MaxLength(40)
  @Matches(/^[a-z0-9-]+$/, {
    message: 'slug must contain only lowercase letters, digits, and hyphens',
  })
  slug: string;

  @ApiProperty({ type: [CreateAdminEventTicketDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CreateAdminEventTicketDto)
  tickets: CreateAdminEventTicketDto[];

  @ApiPropertyOptional({
    example: 'events/ticketed-pre/cover/uuid.jpg',
    description: 'Optional GCS object key returned by POST /storage/upload-url (EVENT_MEDIA COVER)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  posterKey?: string;

  @ApiPropertyOptional({
    example: 'events/ticketed-pre/gallery/uuid.jpg',
    description: 'Optional cropped ticket PDF banner GCS key (EVENT_MEDIA GALLERY)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  pdfBannerKey?: string;
}

export class UpdateAdminEventTicketDto extends CreateAdminEventTicketDto {
  @ApiPropertyOptional({ description: 'Existing tier UUID when updating an existing tier' })
  @IsOptional()
  @IsUUID()
  id?: string;
}

export class UpdateAdminEventDto {
  @ApiPropertyOptional({ example: 'Indie Music Night', maxLength: 200 })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title?: string;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  description?: string | null;

  @ApiPropertyOptional({ example: '2026-12-20T00:00:00.000Z' })
  @IsOptional()
  @IsDateString()
  eventDate?: string;

  @ApiPropertyOptional({ example: '2026-12-21T00:00:00.000Z', nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== '')
  @IsDateString()
  endDate?: string | null;

  @ApiPropertyOptional({ example: '6:00 PM' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  startTime?: string;

  @ApiPropertyOptional({ example: '10:00 PM' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  endTime?: string;

  @ApiPropertyOptional({ example: 'AntiSocial Lower Parel', maxLength: 200 })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  venueName?: string;

  @ApiPropertyOptional({ nullable: true, maxLength: 500 })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(500)
  fullAddress?: string | null;

  @ApiPropertyOptional({ example: 'Mumbai', maxLength: 100 })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  city?: string;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsNumber()
  latitude?: number | null;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsNumber()
  longitude?: number | null;

  @ApiPropertyOptional({ example: 'indie-music-night' })
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(40)
  @Matches(/^[a-z0-9-]+$/, {
    message: 'slug must contain only lowercase letters, digits, and hyphens',
  })
  slug?: string;

  @ApiPropertyOptional({ type: [UpdateAdminEventTicketDto] })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => UpdateAdminEventTicketDto)
  tickets?: UpdateAdminEventTicketDto[];

  @ApiPropertyOptional({
    nullable: true,
    example: 'events/event-uuid/cover/uuid.jpg',
    description: 'GCS object key for cover poster; pass null to remove poster or omit to leave unchanged',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(500)
  posterKey?: string | null;

  @ApiPropertyOptional({
    nullable: true,
    example: 'events/event-uuid/gallery/uuid.jpg',
    description: 'GCS object key for cropped ticket PDF banner; pass null to remove or omit to keep',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(500)
  pdfBannerKey?: string | null;
}
