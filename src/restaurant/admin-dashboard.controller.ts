import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Query, Req } from '@nestjs/common';
import {
  ApiBearerAuth, ApiBody, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Roles } from '../auth/auth.decorators';
import { StaffRequest } from '../auth/jwt-auth.guard';
import { ApiErrorResponseDto, ApiSuccessResponseDto } from '../common/swagger.dto';
import { UserRole } from '../generated/prisma/client';
import {
  AdminBillsQueryDto, AdminComplaintsQueryDto, AdminCustomersQueryDto, BlockCustomerDto,
  AdminDateRangeQueryDto, AdminPageQueryDto, AdminRatingsQueryDto, SalesByItemQueryDto,
} from './admin-dashboard.dto';
import { AdminDashboardService } from './admin-dashboard.service';

@ApiTags('Admin Dashboard')
@ApiBearerAuth('jwt')
@ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
@ApiForbiddenResponse({ type: ApiErrorResponseDto })
@Roles(UserRole.ADMIN, UserRole.MANAGER)
@Controller('admin')
export class AdminDashboardController {
  constructor(private readonly dashboard: AdminDashboardService) {}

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
}
