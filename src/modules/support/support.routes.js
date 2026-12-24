import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/auth.js';
import { validateBody } from '../../middleware/validate.js';
import { supportLimiter } from '../../middleware/rateLimit.js';
import { AppError } from '../../middleware/error.js';
import { getOrderById } from '../orders/orders.service.js';
import { answerSupportQuestion } from './support.service.js';

const router = Router();

const supportAskSchema = z.object({
  order_id: z.string().uuid().optional(),
  orderId: z.string().uuid().optional(),
  question: z.string().min(2).max(600),
});

// POST /api/support/ask — owning customer or admin ONLY
router.post(
  '/ask',
  requireAuth,
  supportLimiter,
  validateBody(supportAskSchema),
  async (req, res) => {
    const orderId = req.validatedBody.order_id || req.validatedBody.orderId || null;

    if (orderId) {
      const order = await getOrderById(orderId);
      const isAllowed =
        req.user.role === 'admin' ||
        (req.user.role === 'customer' && order.customer_id === req.user.id);
      if (!isAllowed) {
        throw new AppError(
          403,
          'FORBIDDEN',
          'Only the owning customer or admin can ask support about this order.'
        );
      }
    } else if (!['customer', 'admin'].includes(req.user.role)) {
      throw new AppError(403, 'FORBIDDEN', 'Only customers or admins can access support.');
    }

    const reply = await answerSupportQuestion({
      user: req.user,
      orderId,
      question: req.validatedBody.question,
    });

    res.json(reply);
  }
);

export default router;
