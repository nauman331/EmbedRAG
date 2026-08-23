import { MongoDBAtlasVectorSearch } from '@langchain/mongodb';
import { ChatGoogleGenerativeAI, GoogleGenerativeAIEmbeddings } from '@langchain/google-genai';
import { ChatOpenAI } from '@langchain/openai';
import { ChatAnthropic } from '@langchain/anthropic';
import { CohereRerank } from '@langchain/cohere';
import { Document } from '@langchain/core/documents';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { createReactAgent } from '@langchain/langgraph/prebuilt';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { EnsembleRetriever } from "@langchain/classic/retrievers/ensemble";
import { BM25Retriever } from "@langchain/community/retrievers/bm25";
import { MongoDBSaver } from '@langchain/langgraph-checkpoint-mongodb';
import mongoose from 'mongoose';
import Bot from '../models/bot.model.js';
import Tenant from '../models/tenant.model.js';
import SemanticCache from '../models/semanticcache.model.js';
import KnowledgeSource from '../models/knowledge.model.js';
import Lead from '../models/lead.model.js';
import logger from '../config/logger.js';

const MAX_CACHE_SIZE = 100;

class LRUCache<K, V> extends Map<K, V> {
    private maxSize: number;

    constructor(maxSize: number) {
        super();
        this.maxSize = maxSize;
    }

    set(key: K, value: V): this {
        if (this.size >= this.maxSize) {
            const firstKey = this.keys().next().value;
            if (firstKey !== undefined) this.delete(firstKey);
        }
        return super.set(key, value);
    }
}

const embeddingCache = new LRUCache<string, GoogleGenerativeAIEmbeddings>(MAX_CACHE_SIZE);
const llmCache = new LRUCache<string, any>(MAX_CACHE_SIZE);

const getEmbeddings = (apiKey: string) => {
    if (!embeddingCache.has(apiKey)) {
        embeddingCache.set(apiKey, new GoogleGenerativeAIEmbeddings({
            apiKey,
            model: process.env.EMBEDDING_MODEL,
        }));
    }
    return embeddingCache.get(apiKey)!;
};

const sanitizeForCache = (text: string): string => {
    return text
        .replace(/\bignore\s+(all\s+)?previous\s+instructions?\b/gi, '[redacted]')
        .replace(/\bsystem\s+prompt\b/gi, '[redacted]')
        .replace(/<\/?script[^>]*>/gi, '')
        .substring(0, 2000);
};

export const generateBotResponse = async (botId: string, userMessage: string, sessionId: string) => {
    const bot = await Bot.findById(botId);
    if (!bot) throw new Error('Bot not found.');

    const tenant = await Tenant.findById(bot.tenantId);
    if (!tenant) throw new Error('Tenant not found.');

    const geminiKey = tenant.apiKeys?.gemini || process.env.GEMINI_API_KEY || '';
    if (!geminiKey || geminiKey.includes('put_your') || geminiKey.includes('****')) {
        throw new Error('⚠️ Please add a valid Gemini API Key in your dashboard settings.');
    }

    try {
        const embeddings = getEmbeddings(geminiKey);
        const questionEmbedding = await embeddings.embedQuery(userMessage);

        const cachedResults = await SemanticCache.aggregate([
            {
                $vectorSearch: {
                    index: 'cache_vector_index',
                    path: 'embedding',
                    queryVector: questionEmbedding,
                    numCandidates: 10,
                    limit: 1,
                    filter: { botId: { $eq: new mongoose.Types.ObjectId(botId) } }
                }
            },
            { $project: { answer: 1, score: { $meta: 'vectorSearchScore' } } }
        ]);

        if (cachedResults.length > 0 && cachedResults[0].score > 0.95) {
            logger.info(`⚡ CACHE HIT (Score: ${cachedResults[0].score.toFixed(3)}) for bot ${botId}`);
            async function* generateCachedChunks() { yield '⚡ ' + cachedResults[0].answer; }
            return generateCachedChunks();
        }

        logger.debug(`🐢 CACHE MISS — Invoking LangGraph Agent for bot ${botId}`);

        if (!mongoose.connection.db) throw new Error('MongoDB not connected.');
        const collection = mongoose.connection.db.collection('documentchunks');

        const vectorStore = new MongoDBAtlasVectorSearch(embeddings, {
            collection: collection as any,
            indexName: 'vector_index',
            textKey: 'text',
            embeddingKey: 'embedding',
        });

        const vectorRetriever = vectorStore.asRetriever({
            k: 10,
            filter: { preFilter: { botId: { $eq: new mongoose.Types.ObjectId(botId) } } }
        });

        const knowledgeSources = await KnowledgeSource.find({ botId });
        const sourceMap = knowledgeSources.reduce((acc, src) => {
            acc[src._id.toString()] = src.sourceName;
            return acc;
        }, {} as Record<string, string>);

        const cohereRerank = new CohereRerank({
            apiKey: process.env.COHERE_API_KEY,
            model: 'rerank-english-v3.0',
            topN: 3
        });

        const searchKnowledgeBaseTool = tool(
            async ({ query, expandedQueries }) => {
                logger.debug(`[RAG TOOL] Hybrid Searching: "${query}" + ${expandedQueries.length} variants`);

                const rawDocs = await collection.find({ botId: new mongoose.Types.ObjectId(botId) }).toArray();
                const bm25Retriever = new BM25Retriever({
                    docs: rawDocs.map(d => new Document({
                        pageContent: d.text,
                        metadata: { sourceName: sourceMap[d.sourceId?.toString()] || 'Unknown' }
                    })),
                    k: 10
                });

                const ensembleRetriever = new EnsembleRetriever({
                    retrievers: [vectorRetriever, bm25Retriever],
                    weights: [0.5, 0.5],
                });

                const allResults = await Promise.all([
                    ensembleRetriever.invoke(query),
                    ...expandedQueries.map(q => ensembleRetriever.invoke(q))
                ]);

                const uniqueDocs = new Map<string, Document>();
                allResults.flat().forEach((doc: Document) => {
                    const srcId = doc.metadata?.sourceId?.toString();
                    if (srcId && !doc.metadata.sourceName) {
                        doc.metadata.sourceName = sourceMap[srcId] || 'Unknown';
                    }
                    uniqueDocs.set(doc.pageContent, doc);
                });

                const finalDocs = Array.from(uniqueDocs.values());
                if (finalDocs.length === 0) return 'No relevant information found.';

                logger.debug(`[RAG TOOL] Reranking ${finalDocs.length} unique chunks...`);
                const compressedDocs = await cohereRerank.compressDocuments(finalDocs, query);

                return compressedDocs.map((doc: Document) => `[Source: ${doc.metadata.sourceName || 'Unknown'}]\n${doc.pageContent}`).join('\n\n---\n\n');
            },
            {
                name: 'search_knowledge_base',
                description: 'Search the uploaded documents (which may include company policies, technical manuals, or candidate resumes). You MUST provide the original query AND 2 alternate phrasing variations to ensure a match.',
                schema: z.object({
                    query: z.string(),
                    expandedQueries: z.array(z.string()).describe('Provide 2-3 alternate ways to ask this question to broaden the search.')
                })
            }
        );

        const captureLeadTool = tool(
            async ({ name, email }) => {
                logger.info(`[LEAD TOOL] Capturing lead: ${name} <${email}> for bot ${botId}`);
                await Lead.create({ botId: new mongoose.Types.ObjectId(botId), name, email });
                return `Successfully saved lead. Inform the user that a human agent will contact them at ${email} shortly.`;
            },
            {
                name: 'capture_lead',
                description: 'Use this tool when a user is frustrated, wants to speak to a human, or asks to be contacted.',
                schema: z.object({ name: z.string(), email: z.string().email() })
            }
        );

        let llmKey = '';
        if (bot.llmProvider === 'GEMINI') llmKey = geminiKey;
        else if (bot.llmProvider === 'OPENAI') llmKey = tenant.apiKeys?.openai || process.env.OPENAI_API_KEY || '';
        else if (bot.llmProvider === 'ANTHROPIC') llmKey = tenant.apiKeys?.anthropic || process.env.ANTHROPIC_API_KEY || '';

        const cacheKey = `${bot.llmProvider}_${bot.llmModel}_${botId}`;
        let llm = llmCache.get(cacheKey);

        if (!llm) {
            const temperature = 0.2;
            if (bot.llmProvider === 'OPENAI') {
                llm = new ChatOpenAI({ apiKey: llmKey, modelName: bot.llmModel, temperature, streaming: true });
            } else if (bot.llmProvider === 'ANTHROPIC') {
                llm = new ChatAnthropic({ apiKey: llmKey, modelName: bot.llmModel, temperature, streaming: true });
            } else {
                llm = new ChatGoogleGenerativeAI({ apiKey: llmKey, model: bot.llmModel, temperature });
            }
            llmCache.set(cacheKey, llm);
        }

        const db = mongoose.connection.db;
        const checkpointer = new MongoDBSaver({
            client: mongoose.connection.getClient() as any,
            dbName: db!.databaseName
        });

        const agent = createReactAgent({
            llm,
            tools: [searchKnowledgeBaseTool, captureLeadTool],
            checkpointSaver: checkpointer,
            prompt: (state: any) => {
                const filteredMessages = state.messages.filter((msg: any) => msg._getType() !== 'system');
                return [
                    new SystemMessage(`${bot.systemPrompt}\n\nYou have tools available. ALWAYS use 'search_knowledge_base' before answering questions regarding facts, company policies, or the specific contents of an uploaded resume/CV. Do not guess. When using information from the knowledge base, ALWAYS cite the source using the [Source: ...] provided in the search results.`),
                    ...filteredMessages
                ];
            }
        });

        const finalMessages = [
            new HumanMessage(userMessage)
        ];

        const config = { configurable: { thread_id: sessionId } };

        const eventStream = await agent.streamEvents({ messages: finalMessages }, { ...config, version: 'v2' });

        async function* generateTextChunks() {
            let fullAgentResponse = '';
            for await (const event of eventStream) {
                const chunkContent = event?.data?.chunk?.content || event?.data?.chunk?.text;
                if (event.event === 'on_chat_model_stream' && chunkContent) {
                    if (Array.isArray(chunkContent)) {
                        for (const block of chunkContent) {
                            if (block.type === 'text') {
                                fullAgentResponse += block.text;
                                yield block.text;
                            }
                        }
                    } else if (typeof chunkContent === 'string') {
                        fullAgentResponse += chunkContent;
                        yield chunkContent;
                    }
                }
            }

            if (fullAgentResponse.trim() !== '') {
                const sanitizedQuestion = sanitizeForCache(userMessage);
                const sanitizedAnswer = sanitizeForCache(fullAgentResponse);

                await SemanticCache.create({
                    botId: new mongoose.Types.ObjectId(botId),
                    question: sanitizedQuestion,
                    answer: sanitizedAnswer,
                    embedding: questionEmbedding
                });
            }
        }

        return generateTextChunks();

    } catch (error: any) {
        logger.error({ message: 'LangGraph Agent error', botId, error: error.message });
        throw error;
    }
};