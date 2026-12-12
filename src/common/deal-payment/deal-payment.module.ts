import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { StorageModule } from '../storage/storage.module';
import { DealPaymentService } from './deal-payment.service';

@Module({
  imports: [PrismaModule, StorageModule],
  providers: [DealPaymentService],
  exports: [DealPaymentService],
})
export class DealPaymentModule {}
