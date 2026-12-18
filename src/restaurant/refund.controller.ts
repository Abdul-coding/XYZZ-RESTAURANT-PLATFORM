import { Body, Controller, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import {
  ApiBadRequestResponse, ApiBearerAuth, ApiBody, ApiConflictResponse, ApiForbiddenResponse,
  ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Roles } from '../auth/auth.decorators';
import { StaffRequest } from '../auth/jwt-auth.guard';
import { ApiErrorResponseDto, ApiSuccessResponseDto } from '../common/swagger.dto';
import { UserRole } from '../generated/prisma/client';
import { RefundOrderDto } from './refund.dto';
import { RefundService } from './refund.service';

@ApiTags('Admin Dashboard')
@ApiBearerAuth('jwt')
@ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
@ApiForbiddenResponse({ type: ApiErrorResponseDto })
@Roles(UserRole.ADMIN, UserRole.MANAGER)
@Controller('admin')
export class RefundController {
  constructor(private readonly refunds: RefundService) {}

  @ApiOperation({
    summary: 'Refund an order',
    description: 'Admin can refund an order at any branch; a Manager only at their own branch. '
      + 'Give a percent (the dashboard defaults to 70) or an exact amount. Partial refunds may be repeated '
      + 'until the paid total is used up. Every refund is written to the audit log with its reason. '
      + 'No payment gateway is connected yet, so the refund is recorded only (settlement RECORDED_ONLY).',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: RefundOrderDto })
  @ApiOkResponse({ type: ApiSuccessResponseDto })
  @ApiBadRequestResponse({ type: ApiErrorResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @ApiConflictResponse({ type: ApiErrorResponseDto })
  @Post('orders/:id/refund')
  refundOrder(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RefundOrderDto,
    @Req() req: StaffRequest,
  ) {
    return this.refunds.refundOrder(req.user!, id, dto, req.ip);
  }
}
