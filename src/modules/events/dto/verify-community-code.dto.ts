import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class VerifyCommunityCodeDto {
  @ApiProperty({ example: 'K7P9M2XQ', description: 'Community access code for this ticketed event' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  code: string;
}
