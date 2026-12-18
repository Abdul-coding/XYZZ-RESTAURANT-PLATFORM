import { ConflictException } from '@nestjs/common';
import { PrismaClientKnownRequestError } from '@prisma/client-runtime-utils';
import { DiningSessionStatus } from '../generated/prisma/client';
import { RestaurantService } from './restaurant.service';

describe('RestaurantService.rating', () => {
  const order = {
    id: 'order-1',
    diningSession: { sessionToken: 'DST_token', status: DiningSessionStatus.COMPLETED },
  };
  const dto = { orderId: 'order-1', rating: 5, feedback: 'Great food and service' };

  function service(rating: object) {
    const prisma = { order: { findUnique: jest.fn().mockResolvedValue(order) }, rating };
    return new RestaurantService(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  }

  it('saves a rating with a note on a completed visit', async () => {
    const create = jest.fn().mockResolvedValue({ id: 'rating-1', ...dto });
    const result = await service({ findUnique: jest.fn().mockResolvedValue(null), create }).rating(dto, 'DST_token');
    expect(create).toHaveBeenCalledWith({ data: dto });
    expect(result).toMatchObject({ feedback: 'Great food and service' });
  });

  it('answers a repeat rating with 409 ALREADY_RATED instead of a database error', async () => {
    const create = jest.fn();
    await expect(service({ findUnique: jest.fn().mockResolvedValue({ id: 'rating-1' }), create }).rating(dto, 'DST_token'))
      .rejects.toBeInstanceOf(ConflictException);
    expect(create).not.toHaveBeenCalled();
  });

  it('maps a concurrent duplicate (P2002) to 409 too', async () => {
    const duplicate = new PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });
    const create = jest.fn().mockRejectedValue(duplicate);
    await expect(service({ findUnique: jest.fn().mockResolvedValue(null), create }).rating(dto, 'DST_token'))
      .rejects.toBeInstanceOf(ConflictException);
  });
});
