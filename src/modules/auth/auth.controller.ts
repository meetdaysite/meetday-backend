import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { AuthService } from './auth.service';
import { RegisterDto } from './dto/register.dto';
import { CompleteProfileDto } from './dto/complete-profile.dto';
import {
  BootstrapTicketedBuyerDto,
  SendEmailOtpDto,
  VerifyEmailOtpDto,
  VerifyTicketedPhoneDto,
} from './dto/verify-contact.dto';
import { GetUser } from '../../common/decorators/get-user.decorator';
import { Public } from '../../common/decorators/public.decorator';

@ApiTags('Auth')
@ApiBearerAuth('firebase-token')
@ApiUnauthorizedResponse({ description: 'Missing or invalid Firebase JWT' })
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('register')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Register after Firebase signup',
    description:
      'Called once by the client immediately after a successful Firebase signup. ' +
      'Identity fields (uid, email, phone, displayName, avatarUrl) are extracted from the verified JWT — never pass them in the body.\n\n' +
      '**Supported providers:**\n' +
      '- `password` (email/password) — email from token, firstName + lastName required in body\n' +
      '- `phone` — phone from token, firstName + lastName required in body; **for HOST registration, `email` must also be provided in the body** (phone tokens carry no email, but hosts need one for transactional mail)\n' +
      '- `google.com` / `apple.com` — email + displayName from token, firstName + lastName optional (token name used as fallback)\n\n' +
      '**accountType: USER** — Creates a standard attendee account. ' +
      'Optionally accepts `vibeType`, `socialStyle`, and `interestIds` to seed the attendee profile at registration time — ' +
      'useful for onboarding flows that ask preference questions upfront. ' +
      '`interests` is an array of `{ interestId, affinity }` objects — UUIDs from `GET /interests`, affinity one of `LIKED | OPEN_TO | DISLIKED`. ' +
      'All other profile fields (username, bio, city, etc.) are set later via `POST /attendee/profile`.\n\n' +
      '**accountType: HOST** — Creates the user with the HOST role and atomically creates a ' +
      'HostProfile (kycStatus: NOT_SUBMITTED, approvalStatus: APPROVED). ' +
      '`hostType` is required; `categoryIds` is optional (categories can be added later via the community profile). ' +
      '`email` is required when the Firebase token carries no email (phone-OTP sign-ups).',
  })
  @ApiBody({
    type: RegisterDto,
    examples: {
      registerAsUser: {
        summary: 'Register as a regular user (phone OTP)',
        value: {
          firstName: 'Rahul',
          lastName: 'Sharma',
          phone: '+919876543210',
          accountType: 'USER',
          vibeType: 'HERE_TO_CONNECT',
          socialStyle: 'OPEN_TO_MEETING',
          interests: [
            { interestId: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', affinity: 'LIKED' },
            { interestId: 'b1ffcd00-0d1c-5f09-cc7e-7cc0ce491b22', affinity: 'OPEN_TO' },
          ],
        },
      },
      registerAsHost: {
        summary: 'Register as a host (phone-OTP sign-up)',
        value: {
          firstName: 'Priya',
          lastName: 'Nair',
          phone: '+919876543211',
          email: 'priya@example.com',
          accountType: 'HOST',
          hostType: 'INDIVIDUAL',
          displayName: 'Mumbai Walks by Priya',
          legalName: 'Priya Nair',
          pan: 'ABCDE1234F',
          categoryIds: ['a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'],
          hostBio: 'I run weekly photography walks across Mumbai exploring hidden heritage.',
          tagline: 'Discover Mumbai through a lens',
          languages: ['English', 'Hindi', 'Marathi'],
          yearsOfExperience: 3,
          totalEventsPreviouslyHosted: 15,
          operatingCities: ['Mumbai', 'Pune'],
          socialLinks: {
            instagram: 'https://instagram.com/mumbaiwalks',
          },
          address: {
            addressLine1: '12, Linking Road',
            addressLine2: 'Bandra West',
            city: 'Mumbai',
            state: 'Maharashtra',
            pincode: '400050',
          },
        },
      },
    },
  })
  @ApiCreatedResponse({
    description: 'User registered. For HOST accountType, response includes the created hostProfile.',
    schema: {
      examples: {
        userResponse: {
          summary: 'USER registration response',
          value: {
            success: true,
            timestamp: '2026-04-08T10:00:00.000Z',
            data: {
              id: 'user-uuid',
              email: null,
              phone: '+919876543210',
              firstName: 'Rahul',
              lastName: 'Sharma',
              avatarUrl: null,
              isActive: true,
              role: { name: 'USER' },
              createdAt: '2026-04-08T10:00:00.000Z',
            },
          },
        },
        hostResponse: {
          summary: 'HOST registration response',
          value: {
            success: true,
            timestamp: '2026-04-08T10:00:00.000Z',
            data: {
              id: 'user-uuid',
              email: 'priya.nair@example.com',
              firstName: 'Priya',
              lastName: 'Nair',
              phone: '+919876543211',
              avatarUrl: null,
              isActive: true,
              role: { name: 'HOST' },
              createdAt: '2026-04-08T10:00:00.000Z',
              hostProfile: {
                id: 'hp-uuid',
                hostType: 'INDIVIDUAL',
                displayName: 'Mumbai Walks by Priya',
                legalName: 'Priya Nair',
                kycStatus: 'NOT_SUBMITTED',
                approvalStatus: 'PENDING',
                currentPlan: 'DISCOVER',
                operatingCities: ['Mumbai', 'Pune'],
                address: {
                  addressLine1: '12, Linking Road',
                  addressLine2: 'Bandra West',
                  city: 'Mumbai',
                  state: 'Maharashtra',
                  pincode: '400050',
                  country: 'India',
                },
                categories: [{ category: { id: 'cat-uuid', name: 'Outdoor Adventures' } }],
              },
            },
          },
        },
      },
    },
  })
  @ApiConflictResponse({ description: 'Firebase UID is already registered.' })
  register(
    @GetUser() tokenUser: {
      uid: string;
      email?: string;
      phone?: string;
      displayName?: string;
      avatarUrl?: string;
      provider: string;
    },
    @Body() dto: RegisterDto,
  ) {
    return this.authService.register(tokenUser, dto);
  }

  @Get('pending-invite')
  @ApiOperation({
    summary: 'Check for a pending team invite before registering',
    description:
      'Called by the onboarding UI right after Firebase signup, before showing the "set up your profile" form — ' +
      'if this email has a pending Brand/Community team invite, the UI can skip straight to a "join <accountName>" ' +
      'step instead (hostType/communityName/brandName etc. are ignored on the actual join anyway).',
  })
  @ApiQuery({ name: 'accountType', enum: ['HOST', 'BRAND'] })
  @ApiOkResponse({ description: '{ matched: boolean, accountName?: string }' })
  checkPendingInvite(
    @GetUser() tokenUser: { email?: string },
    @Query('accountType') accountType: 'HOST' | 'BRAND',
  ) {
    return this.authService.checkPendingInvite(tokenUser.email, accountType);
  }

  @Post('activate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Activate account after password reset',
    description:
      'Called by an invited admin immediately after they have set their password via the Firebase reset link. ' +
      'No request body required — a valid Firebase JWT is sufficient proof that the password was set. ' +
      'Sets `isActive=true` and `mustCompleteProfile=false` so the account becomes fully operational. ' +
      'No `RolesGuard` is applied — the account is inactive at this point and would otherwise be blocked.',
  })
  @ApiOkResponse({
    description: 'Account activated.',
    schema: {
      example: {
        success: true,
        timestamp: '2026-04-13T10:00:00.000Z',
        data: {
          id: 'user-uuid',
          email: 'citymanager@meetday.in',
          firstName: 'Rahul',
          lastName: 'Sharma',
          isActive: true,
          mustCompleteProfile: false,
          role: { name: 'CITY_ADMIN' },
          updatedAt: '2026-04-13T10:05:00.000Z',
        },
      },
    },
  })
  @ApiNotFoundResponse({ description: 'No user record found for this Firebase UID.' })
  @ApiBadRequestResponse({ description: 'Account is already active.' })
  activate(@GetUser('uid') firebaseUid: string) {
    return this.authService.activateAccount(firebaseUid);
  }

  @Post('complete-profile')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Complete profile after admin invite',
    description:
      'Called by an invited admin after they have set their password via the Firebase reset link. ' +
      'Fills in `firstName`, `lastName`, and optionally `phone`, then sets `isActive=true` and ' +
      '`mustCompleteProfile=false` so the account becomes fully operational.\n\n' +
      'No `RolesGuard` is applied here — the invited admin\'s `isActive` is `false` at this point, ' +
      'which would otherwise block them. Only a valid Firebase JWT is required.',
  })
  @ApiBody({
    type: CompleteProfileDto,
    examples: {
      default: {
        summary: 'Admin completing profile',
        value: { firstName: 'Aishik', lastName: 'Sikdar', phone: '+919876543210' },
      },
    },
  })
  @ApiOkResponse({
    description: 'Profile completed. Account is now active.',
    schema: {
      example: {
        success: true,
        timestamp: '2026-04-08T10:00:00.000Z',
        data: {
          id: 'user-uuid',
          email: 'citymanager@meetday.in',
          phone: '+919876543210',
          firstName: 'Aishik',
          lastName: 'Sikdar',
          avatarUrl: null,
          isActive: true,
          mustCompleteProfile: false,
          role: { name: 'CITY_ADMIN' },
          createdAt: '2026-04-08T10:00:00.000Z',
          updatedAt: '2026-04-08T10:05:00.000Z',
        },
      },
    },
  })
  @ApiNotFoundResponse({ description: 'No user record found for this Firebase UID.' })
  @ApiBadRequestResponse({ description: 'Profile is already complete.' })
  completeProfile(
    @GetUser('uid') firebaseUid: string,
    @Body() dto: CompleteProfileDto,
  ) {
    return this.authService.completeProfile(firebaseUid, dto);
  }

  @Get('me')
  @ApiOperation({
    summary: 'Get current user profile',
    description:
      'Returns the full profile of the authenticated user including their role and user profile. ' +
      'Useful for bootstrapping the client app on login.',
  })
  @ApiOkResponse({
    description: 'Authenticated user profile.',
    schema: {
      example: {
        success: true,
        timestamp: '2026-04-08T10:00:00.000Z',
        data: {
          id: 'user-uuid',
          email: 'rahul.sharma@example.com',
          firstName: 'Rahul',
          lastName: 'Sharma',
          phone: '+919876543210',
          avatarUrl: null,
          isActive: true,
          role: { name: 'USER' },
          attendeeProfile: null,
          createdAt: '2026-04-08T10:00:00.000Z',
          updatedAt: '2026-04-08T10:00:00.000Z',
        },
      },
    },
  })
  @ApiNotFoundResponse({ description: 'No DB record found. User must register first.' })
  getMe(@GetUser('uid') firebaseUid: string) {
    return this.authService.getMe(firebaseUid);
  }

  @Post('ticketed/bootstrap')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Bootstrap or fetch isolated ticketing buyer identity',
  })
  bootstrapTicketedBuyer(
    @GetUser()
    tokenUser: {
      uid: string;
      email?: string;
      phone?: string;
      displayName?: string;
      avatarUrl?: string;
      provider: string;
      emailVerified?: boolean;
    },
    @Body() dto: BootstrapTicketedBuyerDto,
  ) {
    return this.authService.bootstrapTicketedBuyer(tokenUser, dto.fullName);
  }

  @Post('ticketed/verify-phone')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Verify and lock a ticketing phone number via an isolated Firebase OTP proof token',
  })
  verifyTicketedPhone(
    @GetUser()
    tokenUser: {
      uid: string;
      email?: string;
      phone?: string;
      displayName?: string;
      avatarUrl?: string;
      provider: string;
      emailVerified?: boolean;
    },
    @Body() dto: VerifyTicketedPhoneDto,
  ) {
    return this.authService.verifyTicketedPhone(tokenUser, dto.phoneProofToken, dto.fullName);
  }

  @Post('ticketed/email-otp/send')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Send a 6-digit email OTP to verify and lock a ticketing email',
  })
  sendTicketedEmailOtp(
    @GetUser()
    tokenUser: {
      uid: string;
      email?: string;
      phone?: string;
      provider: string;
      emailVerified?: boolean;
    },
    @Body() dto: SendEmailOtpDto,
  ) {
    return this.authService.sendTicketedEmailOtp(tokenUser, dto.email);
  }

  @Post('ticketed/email-otp/verify')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Verify a 6-digit email OTP and lock the ticketing email cleanly',
  })
  verifyTicketedEmailOtp(
    @GetUser()
    tokenUser: {
      uid: string;
      email?: string;
      phone?: string;
      provider: string;
      emailVerified?: boolean;
    },
    @Body() dto: VerifyEmailOtpDto,
  ) {
    return this.authService.verifyTicketedEmailOtp(tokenUser, dto.email, dto.otp, dto.fullName);
  }

  @Get('check-phone')
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Check if a phone number is registered',
    description:
      'Public endpoint — no token required. ' +
      'Returns `{ exists: true }` if a user account with the given E.164 phone number exists, ' +
      '`{ exists: false }` otherwise. ' +
      'Intended for the registration screen to warn the user before they attempt to sign up.',
  })
  @ApiQuery({
    name: 'phone',
    description: 'E.164 formatted phone number, e.g. +919876543210',
    example: '+919876543210',
  })
  @ApiOkResponse({
    description: 'Lookup result.',
    schema: { example: { exists: true } },
  })
  checkPhone(@Query('phone') phone: string) {
    return this.authService.checkPhoneExists(phone);
  }
}
