import {
  Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req,
} from '@nestjs/common';
import {
  ApiBearerAuth, ApiBody, ApiConflictResponse, ApiForbiddenResponse, ApiNotFoundResponse,
  ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Roles } from '../auth/auth.decorators';
import { StaffRequest } from '../auth/jwt-auth.guard';
import { ApiErrorResponseDto, ApiSuccessResponseDto } from '../common/swagger.dto';
import { UserRole } from '../generated/prisma/client';
import {
  AdminAuditLogsQueryDto, AdminBillsQueryDto, AdminComplaintsQueryDto, AdminCustomersQueryDto,
  AdminDateRangeQueryDto, AdminPageQueryDto, AdminPaymentsQueryDto, AdminRatingsQueryDto,
  AdminTipsQueryDto, BlockCustomerDto, CreateOfferDto, CreateTaxConfigurationDto, OffersQueryDto,
  ReassignBillDto, SalesByItemQueryDto, TaxConfigurationsQueryDto, UpdateBranchDto,
  UpdateComplaintDto, UpdateCustomerDto,
} from './admin-dashboard.dto';
import { AdminDashboardService } from './admin-dashboard.service';
import { AdminRecordsService } from './admin-records.service';
import { AdminSetupService } from './admin-setup.service';

@ApiTags('Admin Dashboard')
@ApiBearerAuth('jwt')
@ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
@ApiForbiddenResponse({ type: ApiErrorResponseDto })
@Roles(UserRole.ADMIN, UserRole.MANAGER)
@Controller('admin')
export class AdminDashboardController {
  constructor(
    private readonly dashboard: AdminDashboardService,
    private readonly records: AdminRecordsService,
    private readonly setup: AdminSetupService,
  ) {}

  @ApiOperation({ summary: 'Dashboard overview metrics' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @Get('reports/overview')
  overview(@Query() query: AdminDateRangeQueryDto, @Req() req: StaffRequest) {
    return this.dashboard.overview(req.user!, query);
  }

  @ApiOperation({ summary: 'Top-selling menu items' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @Get('reports/sales-by-item')
  salesByItem(@Query() query: SalesByItemQueryDto, @Req() req: StaffRequest) {
    return this.dashboard.salesByItem(req.user!, query);
  }

  @ApiOperation({ summary: 'List payment intents and pending table bills' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @Get('bills')
  bills(@Query() query: AdminBillsQueryDto, @Req() req: StaffRequest) {
    return this.dashboard.bills(req.user!, query);
  }

  @ApiOperation({ summary: 'List customer complaints' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @Get('complaints')
  complaints(@Query() query: AdminComplaintsQueryDto, @Req() req: StaffRequest) {
    return this.dashboard.complaints(req.user!, query);
  }

  @ApiOperation({ summary: 'List refunded payments' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @Get('refunds')
  refunds(@Query() query: AdminPageQueryDto, @Req() req: StaffRequest) {
    return this.dashboard.refunds(req.user!, query);
  }

  @ApiOperation({ summary: 'List ratings with average and distribution' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @Get('ratings')
  ratings(@Query() query: AdminRatingsQueryDto, @Req() req: StaffRequest) {
    return this.dashboard.ratings(req.user!, query);
  }

  @ApiOperation({
    summary: 'List customers',
    description: 'Search by name, phone, or email. Newest customers first. Managers only see customers who visited their branch. Soft-deleted customers are hidden.',
  })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @Get('customers')
  listCustomers(@Query() query: AdminCustomersQueryDto, @Req() req: StaffRequest) {
    return this.dashboard.listCustomers(req.user!, query);
  }

  @ApiOperation({
    summary: 'Block or unblock a customer',
    description: 'Platform-wide. Managers may only act on customers who visited their branch. Blocked customers cannot identify or check out.',
  })
  @ApiBody({ type: BlockCustomerDto })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @Patch('customers/:id/block')
  setCustomerBlocked(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: BlockCustomerDto,
    @Req() req: StaffRequest,
  ) {
    return this.dashboard.setCustomerBlocked(req.user!, id, dto.blocked);
  }

  @ApiOperation({
    summary: 'Soft-delete a customer',
    description: 'Admin only. Hides the customer from all listings and frees phone/email for a new account.',
  })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @Roles(UserRole.ADMIN)
  @Delete('customers/:id')
  softDeleteCustomer(@Param('id', ParseUUIDPipe) id: string, @Req() req: StaffRequest) {
    return this.dashboard.softDeleteCustomer(req.user!, id);
  }

  @ApiOperation({
    summary: 'List captured payments',
    description: 'Filter by status, collection method (cash/card/UPI) and provider. The summary covers every row matching the filters, not just this page.',
  })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @Get('payments')
  payments(@Query() query: AdminPaymentsQueryDto, @Req() req: StaffRequest) {
    return this.dashboard.payments(req.user!, query);
  }

  @ApiOperation({ summary: 'List tips with total and average' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @Get('tips')
  tips(@Query() query: AdminTipsQueryDto, @Req() req: StaffRequest) {
    return this.dashboard.tips(req.user!, query);
  }

  @ApiOperation({
    summary: 'List audit log entries',
    description: 'Newest first. Audit logs have no branch, so managers (and an admin branch filter) see entries whose actor is assigned to that branch.',
  })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @Get('audit-logs')
  auditLogs(@Query() query: AdminAuditLogsQueryDto, @Req() req: StaffRequest) {
    return this.dashboard.auditLogs(req.user!, query);
  }

  @ApiOperation({ summary: 'Order detail', description: 'Items, bill, payments, rating, complaints, tips and audit trail.' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @Get('orders/:id')
  orderDetail(@Param('id', ParseUUIDPipe) id: string, @Req() req: StaffRequest) {
    return this.records.orderDetail(req.user!, id);
  }

  @ApiOperation({ summary: 'Complaint detail' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @Get('complaints/:id')
  complaintDetail(@Param('id', ParseUUIDPipe) id: string, @Req() req: StaffRequest) {
    return this.records.complaintDetail(req.user!, id);
  }

  @ApiOperation({ summary: 'Change complaint status', description: 'Returns the updated complaint detail. Notes are not supported yet.' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: UpdateComplaintDto })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @Patch('complaints/:id')
  updateComplaint(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateComplaintDto,
    @Req() req: StaffRequest,
  ) {
    return this.records.updateComplaintStatus(req.user!, id, dto.status);
  }

  @ApiOperation({
    summary: 'Customer detail',
    description: 'Sessions, orders, complaints and ratings (latest 50 each). Managers see history at their branches only.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @Get('customers/:id')
  customerDetail(@Param('id', ParseUUIDPipe) id: string, @Req() req: StaffRequest) {
    return this.dashboard.customerDetail(req.user!, id);
  }

  @ApiOperation({
    summary: 'Edit customer name, phone or email',
    description: 'Send null to clear phone or email. A customer must keep at least one of them. 409 if another customer already uses the phone or email.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: UpdateCustomerDto })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @ApiConflictResponse({ type: ApiErrorResponseDto })
  @Patch('customers/:id')
  updateCustomer(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCustomerDto,
    @Req() req: StaffRequest,
  ) {
    return this.dashboard.updateCustomer(req.user!, id, dto);
  }

  @ApiOperation({
    summary: 'Staff member detail',
    description: 'Same fields as GET /admin/users plus branch assignments and recent audit activity. Managers can open staff of their own branch only.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @Get('users/:id')
  staffDetail(@Param('id', ParseUUIDPipe) id: string, @Req() req: StaffRequest) {
    return this.records.staffDetail(req.user!, id);
  }

  @ApiOperation({ summary: 'Cancel an unpaid table bill', description: 'Any pending bill in the caller’s branch scope. Frees the collector waiter. No payment is taken.' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @ApiConflictResponse({ type: ApiErrorResponseDto })
  @Patch('bills/:id/cancel')
  cancelBill(@Param('id', ParseUUIDPipe) id: string, @Req() req: StaffRequest) {
    return this.setup.cancelBill(req.user!, id);
  }

  @ApiOperation({ summary: 'Give an unpaid bill to another waiter', description: 'The new waiter must be an active waiter at the bill’s branch.' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: ReassignBillDto })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @ApiConflictResponse({ type: ApiErrorResponseDto })
  @Patch('bills/:id/reassign')
  reassignBill(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReassignBillDto,
    @Req() req: StaffRequest,
  ) {
    return this.setup.reassignBill(req.user!, id, dto.waiterId);
  }

  @ApiOperation({ summary: 'List tax configurations', description: 'Includes platform-wide taxes and the branch-specific ones in scope.' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @Get('tax-configurations')
  taxConfigurations(@Query() query: TaxConfigurationsQueryDto, @Req() req: StaffRequest) {
    return this.setup.listTaxConfigurations(req.user!, query);
  }

  @ApiOperation({ summary: 'Create a tax configuration', description: 'Admin only. Leave out branchId for a platform-wide tax.' })
  @ApiBody({ type: CreateTaxConfigurationDto })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @Roles(UserRole.ADMIN)
  @Post('tax-configurations')
  createTaxConfiguration(@Body() dto: CreateTaxConfigurationDto, @Req() req: StaffRequest) {
    return this.setup.createTaxConfiguration(req.user!, dto);
  }

  @ApiOperation({ summary: 'List offers' })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @Get('offers')
  offers(@Query() query: OffersQueryDto, @Req() req: StaffRequest) {
    return this.setup.listOffers(req.user!, query);
  }

  @ApiOperation({ summary: 'Create an offer', description: 'Managers can create offers for their own branch. Datetimes are stored as sent.' })
  @ApiBody({ type: CreateOfferDto })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @Post('offers')
  createOffer(@Body() dto: CreateOfferDto, @Req() req: StaffRequest) {
    return this.setup.createOffer(req.user!, dto);
  }

  @ApiOperation({ summary: 'Edit a branch', description: 'Admin only. Name, address, map pin and active state. The branch code cannot change.' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: UpdateBranchDto })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @Roles(UserRole.ADMIN)
  @Patch('branches/:id')
  updateBranch(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateBranchDto,
    @Req() req: StaffRequest,
  ) {
    return this.setup.updateBranch(req.user!, id, dto);
  }
}
