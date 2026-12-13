import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  RawBody,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiExcludeEndpoint,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { GetUser } from '../../common/decorators/get-user.decorator';
import { PaymentsService } from './payments.service';
import { InitiatePaymentDto } from './dto/initiate-payment.dto';
import { VerifyPaymentDto } from './dto/verify-payment.dto';

@ApiTags('Payments')
@Controller('payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Post('initiate')
  @ApiBearerAuth('firebase-token')
  @UseGuards(RolesGuard)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Create a Razorpay order for an existing internal order',
    description:
      'Calls the Razorpay API to create a payment order. Returns the razorpayOrderId, amount, currency, and keyId needed to open the Razorpay checkout modal. Idempotent: calling again for the same orderId returns the existing Razorpay order.',
  })
  @ApiCreatedResponse({ description: 'Razorpay order created. Returns { razorpayOrderId, amount, currency, keyId }.' })
  @ApiBadRequestResponse({ description: 'Order is not in PENDING_PAYMENT status, or amount below minimum (100 paise).' })
  @ApiForbiddenResponse({ description: 'Order belongs to a different user.' })
  @ApiNotFoundResponse({ description: 'Internal order not found.' })
  initiatePayment(
    @GetUser('id') userId: string,
    @Body() dto: InitiatePaymentDto,
    @GetUser('roles') userRoles?: string[],
  ) {
    return this.paymentsService.initiatePayment(userId, dto, userRoles);
  }

  @Post('verify')
  @ApiBearerAuth('firebase-token')
  @UseGuards(RolesGuard)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Verify Razorpay payment signature and confirm order',
    description:
      'Verifies the HMAC-SHA256 signature returned by the Razorpay checkout. On success: marks the order CONFIRMED, stores razorpayPaymentId, fires confirmation email, notifications, and audit log.',
  })
  @ApiOkResponse({ description: 'Payment verified. Order is now CONFIRMED.' })
  @ApiUnauthorizedResponse({ description: 'Invalid payment signature.' })
  @ApiBadRequestResponse({ description: 'razorpayOrderId mismatch or order not in PENDING_PAYMENT status.' })
  @ApiForbiddenResponse({ description: 'Order belongs to a different user.' })
  @ApiNotFoundResponse({ description: 'Order not found.' })
  verifyPayment(
    @GetUser('id') userId: string,
    @Body() dto: VerifyPaymentDto,
    @GetUser('roles') userRoles?: string[],
  ) {
    return this.paymentsService.verifyPayment(userId, dto, userRoles);
  }

  @Post('webhook')
  @Public()
  @SkipThrottle()
  @HttpCode(HttpStatus.OK)
  @ApiExcludeEndpoint()
  @ApiOkResponse({ description: 'Webhook processed.' })
  @ApiUnauthorizedResponse({ description: 'Invalid Razorpay webhook signature.' })
  handleWebhook(
    @RawBody() rawBody: Buffer | undefined,
    @Headers('x-razorpay-signature') signature: string | undefined,
  ) {
    return this.paymentsService.handleRazorpayWebhook(rawBody, signature);
  }
}
