import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class BootstrapTicketedBuyerDto {
  @ApiPropertyOptional({ example: 'Adrita Guha' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  fullName?: string;
}

export class VerifyTicketedPhoneDto {
  @ApiProperty({ description: 'Firebase ID token obtained from isolated phone OTP verification' })
  @IsString()
  @MinLength(20)
  phoneProofToken: string;

  @ApiPropertyOptional({ example: 'Adrita Guha' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  fullName?: string;
}

export class SendEmailOtpDto {
  @ApiProperty({ example: 'user@example.com' })
  @IsEmail({}, { message: 'Please enter a valid email address' })
  @MaxLength(255)
  email: string;
}

export class VerifyEmailOtpDto {
  @ApiProperty({ example: 'user@example.com' })
  @IsEmail({}, { message: 'Please enter a valid email address' })
  @MaxLength(255)
  email: string;

  @ApiProperty({ example: '123456' })
  @IsString()
  @Matches(/^\d{6}$/, { message: 'OTP must be a 6-digit code' })
  otp: string;

  @ApiPropertyOptional({ example: 'Adrita Guha' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  fullName?: string;
}
