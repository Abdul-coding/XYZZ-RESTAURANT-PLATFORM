import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean, IsDateString, IsEmail, IsEnum, IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, IsUUID, Max,
  MaxLength, Min, MinLength, ValidateIf,
} from 'class-validator';
import {
  CollectionMethod, ComplaintStatus, PaymentIntentStatus, PaymentStatus,
} from '../generated/prisma/client';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class AdminBranchQueryDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional() @IsUUID() branchId?: string;
}

export class AdminDateRangeQueryDto extends AdminBranchQueryDto {
  @ApiPropertyOptional({ example: '2026-10-17T00:00:00.000Z' })
  @IsOptional() @IsDateString() from?: string;

  @ApiPropertyOptional({ example: '2026-10-17T23:59:59.999Z' })
  @IsOptional() @IsDateString() to?: string;
}

export class AdminPageQueryDto extends AdminDateRangeQueryDto {
  @ApiPropertyOptional({ example: 1, minimum: 1, default: 1 })
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;

  @ApiPropertyOptional({ example: 25, minimum: 1, maximum: 100, default: 25 })
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) size?: number;
}

export class OpenVisitsQueryDto extends AdminBranchQueryDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional() @IsUUID() tableId?: string;
}

export class AdminBillsQueryDto extends AdminPageQueryDto {
  @ApiPropertyOptional({ enum: PaymentIntentStatus })
  @IsOptional() @IsEnum(PaymentIntentStatus) status?: PaymentIntentStatus;
}

export class AdminComplaintsQueryDto extends AdminPageQueryDto {
  @ApiPropertyOptional({ enum: ComplaintStatus })
  @IsOptional() @IsEnum(ComplaintStatus) status?: ComplaintStatus;
}

export class AdminRatingsQueryDto extends AdminPageQueryDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 5 })
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(5) rating?: number;
}

export class SalesByItemQueryDto extends AdminDateRangeQueryDto {
  @ApiPropertyOptional({ example: 10, minimum: 1, maximum: 100, default: 10 })
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

export const REPORT_GROUPINGS = ['day', 'week', 'month'] as const;
export type ReportGrouping = (typeof REPORT_GROUPINGS)[number];

export class ReportRangeQueryDto extends AdminDateRangeQueryDto {
  @ApiPropertyOptional({
    example: 330,
    minimum: -720,
    maximum: 840,
    default: 0,
    description: 'Minutes east of UTC used to cut days, weeks, and months (330 for India). Defaults to UTC.',
  })
  @IsOptional() @Type(() => Number) @IsInt() @Min(-720) @Max(840) tzOffset?: number;
}

export class SalesSummaryQueryDto extends ReportRangeQueryDto {
  @ApiPropertyOptional({ enum: REPORT_GROUPINGS, default: 'day' })
  @IsOptional() @IsIn(REPORT_GROUPINGS) groupBy?: ReportGrouping;
}

export class FeedbackReportQueryDto extends SalesSummaryQueryDto {}

export class ReportLimitQueryDto extends ReportRangeQueryDto {
  @ApiPropertyOptional({ example: 10, minimum: 1, maximum: 100, default: 10 })
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

export class AdminCustomersQueryDto extends AdminPageQueryDto {
  @ApiPropertyOptional({ example: 'alex', description: 'Partial match on name, phone, or email.' })
  @IsOptional() @IsString() @MaxLength(120)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  search?: string;
}

export class BlockCustomerDto {
  @ApiProperty({ example: true })
  @IsBoolean()
  blocked!: boolean;
}

export class AdminPaymentsQueryDto extends AdminPageQueryDto {
  @ApiPropertyOptional({ enum: PaymentStatus })
  @IsOptional() @IsEnum(PaymentStatus) status?: PaymentStatus;

  @ApiPropertyOptional({ enum: CollectionMethod, description: 'Cash, card or UPI collected at the table.' })
  @IsOptional() @IsEnum(CollectionMethod) method?: CollectionMethod;

  @ApiPropertyOptional({ example: 'razorpay' })
  @IsOptional() @IsString() @MaxLength(60) @Transform(trim) provider?: string;
}

export class AdminTipsQueryDto extends AdminPageQueryDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'Waiter user id.' })
  @IsOptional() @IsUUID() waiterId?: string;
}

export class AdminAuditLogsQueryDto extends AdminPageQueryDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional() @IsUUID() actorId?: string;

  @ApiPropertyOptional({ example: 'ORDER_CANCELLED' })
  @IsOptional() @IsString() @MaxLength(80) @Transform(trim) action?: string;

  @ApiPropertyOptional({ example: 'Order' })
  @IsOptional() @IsString() @MaxLength(80) @Transform(trim) resourceType?: string;
}

export class UpdateComplaintDto {
  @ApiProperty({ enum: ComplaintStatus })
  @IsEnum(ComplaintStatus) status!: ComplaintStatus;
}

export class UpdateCustomerDto {
  @ApiPropertyOptional({ example: 'Alex Kumar' })
  @IsOptional() @IsString() @MaxLength(120) @Transform(trim) name?: string;

  @ApiPropertyOptional({ example: '+919876543210', description: 'Cannot be cleared: a customer needs both phone and email.' })
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(32) phone?: string;

  @ApiPropertyOptional({ example: 'alex@example.com', description: 'Cannot be cleared: a customer needs both phone and email.' })
  @IsOptional() @IsEmail() @MaxLength(160) email?: string;
}

export class ReassignBillDto {
  @ApiProperty({ format: 'uuid', description: 'User id of the waiter who should collect the bill.' })
  @IsUUID() waiterId!: string;
}

export class TaxConfigurationsQueryDto extends AdminBranchQueryDto {}

export class CreateTaxConfigurationDto {
  @ApiProperty({ example: 'GST 5%' })
  @IsString() @MinLength(2) @MaxLength(80) @Transform(trim) name!: string;

  @ApiProperty({ example: 5, minimum: 0, maximum: 100 })
  @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100) percentage!: number;

  @ApiPropertyOptional({ format: 'uuid', description: 'Leave out to apply to every branch.' })
  @IsOptional() @IsUUID() branchId?: string;

  @ApiPropertyOptional({ example: '2026-12-16T00:00:00.000Z', description: 'Defaults to now.' })
  @IsOptional() @IsDateString() validFrom?: string;

  @ApiPropertyOptional({ example: '2027-03-31T23:59:59.999Z' })
  @IsOptional() @IsDateString() validUntil?: string;

  @ApiPropertyOptional({ default: true })
  @IsOptional() @IsBoolean() isActive?: boolean;
}

export class OffersQueryDto extends AdminBranchQueryDto {}

export class CreateOfferDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID() branchId!: string;

  @ApiProperty({ example: 'Weekday lunch' })
  @IsString() @MinLength(2) @MaxLength(120) @Transform(trim) title!: string;

  @ApiPropertyOptional({ example: '10% off mains, 12-3pm' })
  @IsOptional() @IsString() @MaxLength(500) @Transform(trim) description?: string;

  @ApiProperty({ example: 10, minimum: 0.01, maximum: 100 })
  @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(100) discountPercentage!: number;

  @ApiProperty({ example: '2026-12-16T12:00:00.000Z', description: 'ISO datetime as sent by the client.' })
  @IsDateString() validFrom!: string;

  @ApiProperty({ example: '2026-12-31T15:00:00.000Z' })
  @IsDateString() validTo!: string;

  @ApiPropertyOptional({ default: true })
  @IsOptional() @IsBoolean() isActive?: boolean;
}

export class UpdateBranchDto {
  @ApiPropertyOptional({ example: 'XYZZ Indiranagar' })
  @IsOptional() @IsString() @MinLength(2) @MaxLength(120) @Transform(trim) name?: string;

  @ApiPropertyOptional({ example: '12 100 Feet Rd, Bengaluru', nullable: true })
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsString() @MaxLength(300) address?: string | null;

  @ApiPropertyOptional({ example: 12.9716, nullable: true, minimum: -90, maximum: 90 })
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @Type(() => Number) @IsNumber() @Min(-90) @Max(90) latitude?: number | null;

  @ApiPropertyOptional({ example: 77.5946, nullable: true, minimum: -180, maximum: 180 })
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @Type(() => Number) @IsNumber() @Min(-180) @Max(180) longitude?: number | null;

  @ApiPropertyOptional()
  @IsOptional() @IsBoolean() isActive?: boolean;
}
