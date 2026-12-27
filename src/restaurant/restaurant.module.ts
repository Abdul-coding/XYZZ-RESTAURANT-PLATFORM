import { Module } from '@nestjs/common';
import { RestaurantController } from './restaurant.controller';
import { RestaurantService } from './restaurant.service';
import { AuditLogService } from './audit-log.service';
import { EVENT_PUBLISHER, EVENT_STREAM_PROVIDER } from './event-publisher';
import { InMemoryEventPublisher } from './in-memory-event-publisher';
import { WaiterAssignmentService } from './waiter-assignment.service';
import { CustomerService } from './customer.service';
import { CheckoutService } from './checkout.service';
import { SessionVisitService } from './session-visit.service';
import { SessionExpiryService } from './session-expiry.service';
import { AdminDashboardController } from './admin-dashboard.controller';
import { AdminDashboardService } from './admin-dashboard.service';
import { AdminRecordsService } from './admin-records.service';
import { AdminReportsService } from './admin-reports.service';
import { AdminSetupService } from './admin-setup.service';
import { RefundController } from './refund.controller';
import { RefundService } from './refund.service';

@Module({
  controllers: [RestaurantController, AdminDashboardController, RefundController],
  providers: [
    RestaurantService,
    CustomerService,
    CheckoutService,
    SessionExpiryService,
    SessionVisitService,
    AdminDashboardService,
    AdminRecordsService,
    AdminReportsService,
    AdminSetupService,
    RefundService,
    AuditLogService,
    WaiterAssignmentService,
    InMemoryEventPublisher,
    { provide: EVENT_PUBLISHER, useExisting: InMemoryEventPublisher },
    { provide: EVENT_STREAM_PROVIDER, useExisting: InMemoryEventPublisher },
  ],
})
export class RestaurantModule {}
