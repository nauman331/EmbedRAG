import { Request, Response } from 'express';
import multer from 'multer';
import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters';
import { GoogleGenerativeAIEmbeddings } from '@langchain/google-genai';
import { PDFLoader } from '@langchain/community/document_loaders/fs/pdf';
import { CSVLoader } from '@langchain/community/document_loaders/fs/csv';
import { DocxLoader } from '@langchain/community/document_loaders/fs/docx';
import { CheerioWebBaseLoader } from '@langchain/community/document_loaders/web/cheerio';
import { Document } from '@langchain/core/documents';

import Bot from '../models/bot.model.js';
import Tenant from '../models/tenant.model.js';
import KnowledgeSource from '../models/knowledge.model.js';
import DocumentChunk from '../models/documentchunk.model.js';
import { AuthRequest } from '../middlewares/auth.middleware.js';
import mongoose from 'mongoose';

const storage = multer.memoryStorage();

export const upload = multer({
    storage,
    limits: {
        fileSize: 10 * 1024 * 1024,
    },
    fileFilter: (_req, file, cb) => {
        const allowedTypes = [
            'application/pdf',
            'text/plain',
            'text/csv',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        ];
        if (allowedTypes.includes(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error('Invalid file type. Only PDF, TXT, CSV, and DOCX files are accepted.'));
        }
    }
});

const processAndStoreDocs = async (
    rawDocs: Document[],
    tenant: any,
    tenantId: string,
    botId: string,
    knowledgeSource: any,
    res: Response
) => {
    const textSplitter = new RecursiveCharacterTextSplitter({
        chunkSize: 1000,
        chunkOverlap: 200,
    });

    const docs = await textSplitter.splitDocuments(rawDocs);

    const embeddings = new GoogleGenerativeAIEmbeddings({
        apiKey: tenant.apiKeys.gemini,
        model: process.env.EMBEDDING_MODEL || 'text-embedding-004',
    });

    const textsToEmbed = docs.map(doc => doc.pageContent);
    const vectorArrays = await embeddings.embedDocuments(textsToEmbed);

    const chunkDocs = docs.map((doc, index) => ({
        tenantId: new mongoose.Types.ObjectId(tenantId),
        botId: new mongoose.Types.ObjectId(botId),
        sourceId: knowledgeSource._id,
        text: doc.pageContent,
        embedding: vectorArrays[index]
    }));

    await DocumentChunk.insertMany(chunkDocs);

    knowledgeSource.status = 'COMPLETED';
    knowledgeSource.chunkCount = chunkDocs.length;
    await knowledgeSource.save();

    return res.status(200).json({
        message: 'Knowledge base updated successfully!',
        sourceId: knowledgeSource._id,
        chunksCreated: chunkDocs.length
    });
};

const handleProcessingError = async (error: any, knowledgeSource: any, res: Response) => {
    console.error('Error processing knowledge:', error);
    if (knowledgeSource) {
        try {
            knowledgeSource.status = 'FAILED';
            await knowledgeSource.save();
        } catch (saveErr) {
            console.error('Failed to update knowledge source status to FAILED:', saveErr);
        }
    }
    if (error.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'File too large. Maximum size is 10 MB.' });
    }
    if (error.message?.includes('Invalid file type')) {
        return res.status(415).json({ error: error.message });
    }
    if (error?.status === 401 || error?.status === 429 || error?.message?.includes('API key')) {
        return res.status(401).json({
            error: '🔒 Authentication or Quota failed with Gemini. Please check your API key in the dashboard.'
        });
    }
    return res.status(500).json({ error: 'Failed to process document. Please try again.' });
};

export const uploadKnowledge = async (req: AuthRequest, res: Response): Promise<any> => {
    let knowledgeSource: any = null;
    try {
        const tenantId = req.user?.tenantId;
        const { botId } = req.body;
        const file = req.file;

        if (!file || !botId) return res.status(400).json({ error: 'Missing file or botId.' });
        if (!tenantId) return res.status(401).json({ error: 'Unauthorized.' });

        const tenant = await Tenant.findById(tenantId);
        if (!tenant) return res.status(401).json({ error: 'Unauthorized.' });

        const bot = await Bot.findById(botId);
        if (!bot || bot.tenantId.toString() !== tenantId) return res.status(404).json({ error: 'Bot not found.' });
        if (!tenant.apiKeys?.gemini) return res.status(400).json({ error: 'Missing Gemini API Key.' });

        let fileType: 'PDF' | 'URL' | 'TEXT' | 'CSV' | 'DOCX' = 'PDF';
        if (file.mimetype === 'text/plain') fileType = 'TEXT';
        else if (file.mimetype === 'text/csv') fileType = 'CSV';
        else if (file.mimetype === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') fileType = 'DOCX';

        knowledgeSource = await KnowledgeSource.create({
            tenantId, botId, type: fileType, sourceName: file.originalname, status: 'PROCESSING'
        });

        const blob = new Blob([file.buffer as unknown as BlobPart], { type: file.mimetype });

        let rawDocs: Document[] = [];
        if (fileType === 'TEXT') {
            rawDocs = [new Document({ pageContent: await blob.text() })];
        } else {
            let loader: any;
            if (fileType === 'PDF') loader = new PDFLoader(blob);
            else if (fileType === 'CSV') loader = new CSVLoader(blob);
            else if (fileType === 'DOCX') loader = new DocxLoader(blob);

            rawDocs = await loader.load();
        }

        return await processAndStoreDocs(rawDocs, tenant, tenantId, botId, knowledgeSource, res);
    } catch (error: any) {
        return handleProcessingError(error, knowledgeSource, res);
    }
};

export const uploadUrl = async (req: AuthRequest, res: Response): Promise<any> => {
    let knowledgeSource: any = null;
    try {
        const tenantId = req.user?.tenantId;
        const { botId, url } = req.body;

        if (!url || !botId) return res.status(400).json({ error: 'Missing url or botId.' });
        if (!tenantId) return res.status(401).json({ error: 'Unauthorized.' });

        const tenant = await Tenant.findById(tenantId);
        if (!tenant) return res.status(401).json({ error: 'Unauthorized.' });

        const bot = await Bot.findById(botId);
        if (!bot || bot.tenantId.toString() !== tenantId) return res.status(404).json({ error: 'Bot not found.' });
        if (!tenant.apiKeys?.gemini) return res.status(400).json({ error: 'Missing Gemini API Key.' });

        knowledgeSource = await KnowledgeSource.create({
            tenantId, botId, type: 'URL', sourceName: url, status: 'PROCESSING'
        });

        const loader = new CheerioWebBaseLoader(url);
        const rawDocs = await loader.load();

        return await processAndStoreDocs(rawDocs, tenant, tenantId, botId, knowledgeSource, res);
    } catch (error: any) {
        return handleProcessingError(error, knowledgeSource, res);
    }
};

export const uploadText = async (req: AuthRequest, res: Response): Promise<any> => {
    let knowledgeSource: any = null;
    try {
        const tenantId = req.user?.tenantId;
        const { botId, text, title } = req.body;

        if (!text || !botId || !title) return res.status(400).json({ error: 'Missing text, title, or botId.' });
        if (!tenantId) return res.status(401).json({ error: 'Unauthorized.' });

        const tenant = await Tenant.findById(tenantId);
        if (!tenant) return res.status(401).json({ error: 'Unauthorized.' });

        const bot = await Bot.findById(botId);
        if (!bot || bot.tenantId.toString() !== tenantId) return res.status(404).json({ error: 'Bot not found.' });
        if (!tenant.apiKeys?.gemini) return res.status(400).json({ error: 'Missing Gemini API Key.' });

        knowledgeSource = await KnowledgeSource.create({
            tenantId, botId, type: 'TEXT', sourceName: title, status: 'PROCESSING'
        });

        const rawDocs = [new Document({ pageContent: text })];
        return await processAndStoreDocs(rawDocs, tenant, tenantId, botId, knowledgeSource, res);
    } catch (error: any) {
        return handleProcessingError(error, knowledgeSource, res);
    }
};

export const getKnowledgeSources = async (req: Request, res: Response): Promise<any> => {
    try {
        const botId = req.params.botId;
        const sources = await KnowledgeSource.find({ botId }).sort({ createdAt: -1 });
        return res.status(200).json(sources);
    } catch (error) {
        console.error('Error fetching knowledge sources:', error);
        return res.status(500).json({ error: 'Failed to fetch knowledge sources' });
    }
};

export const deleteKnowledgeSource = async (req: AuthRequest, res: Response): Promise<any> => {
    try {
        const sourceId = req.params.sourceId;

        const source = await KnowledgeSource.findById(sourceId);
        if (!source) return res.status(404).json({ error: 'Knowledge source not found.' });
        if (source.tenantId.toString() !== req.user?.tenantId) return res.status(404).json({ error: 'Knowledge source not found.' });

        await DocumentChunk.deleteMany({ sourceId });
        await KnowledgeSource.findByIdAndDelete(sourceId);

        return res.status(200).json({ message: 'Document and vector chunks deleted successfully.' });
    } catch (error) {
        console.error('Error deleting knowledge source:', error);
        return res.status(500).json({ error: 'Failed to delete knowledge source' });
    }
};