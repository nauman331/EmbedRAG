import { Router } from 'express';
import { upload, uploadKnowledge, uploadUrl, uploadText, getKnowledgeSources, deleteKnowledgeSource } from '../controllers/knowledge.controller.js';
import { requireAuth, requireBotOwnership } from '../middlewares/auth.middleware.js';

const router = Router();

router.post('/upload', requireAuth, upload.single('file'), uploadKnowledge);
router.post('/url', requireAuth, uploadUrl);
router.post('/text', requireAuth, uploadText);
router.get('/:botId', requireAuth, requireBotOwnership, getKnowledgeSources);
router.delete('/:sourceId', requireAuth, deleteKnowledgeSource);

export default router;