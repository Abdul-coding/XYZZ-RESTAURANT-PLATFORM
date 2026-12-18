import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/** Why a Manager or Admin gave money back. "Other" needs a note. */
export const REFUND_REASONS = [
  'Food quality issue',
  'Wrong item served',
  'Missing item',
  'Long wait',
  'Order cancelled',
  'Service complaint',
  'Goodwill gesture',
  'Other',
] as const;

/** Spec §6.8: the dialog starts at 70% of the paid total. */
export const DEFAULT_REFUND_PERCENT = 70;

export class RefundOrderDto {
  @ApiPropertyOptional({
    minimum: 0.01, maximum: 100, example: DEFAULT_REFUND_PERCENT,
    description: 'Percent of the paid total to refund. Give this or amount, not both.',
  })
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(100)
  percent?: number;

  @ApiPropertyOptional({
    minimum: 0.01, example: 250,
    description: 'Exact amount to refund. Give this or percent, not both.',
  })
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01)
  amount?: number;

  @ApiProperty({ enum: REFUND_REASONS, example: 'Food quality issue' })
  @IsIn(REFUND_REASONS)
  reason!: (typeof REFUND_REASONS)[number];

  @ApiPropertyOptional({ example: 'Soup was cold, guest returned it', maxLength: 500 })
  @IsOptional() @IsString() @MaxLength(500)
  note?: string;
}
