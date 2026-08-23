import { Router } from 'express';
import { getConversations, takeOverConversation, adminReply } from '../controllers/conversation.controller.js';
import { requireAuth, requireBotOwnership } from '../middlewares/auth.middleware.js';

const router = Router();

router.get('/:botId', requireAuth, requireBotOwnership, getConversations);
router.post('/:sessionId/takeover', requireAuth, takeOverConversation);
router.post('/:sessionId/reply', requireAuth, adminReply);

export default router;