import { router, protectedProcedure } from "../_core/trpc";
import { z } from "zod";
import { getDb } from "../db";
import { chatHistory, notes as notesTable } from "../../drizzle/schema";
import { eq, and, desc } from "drizzle-orm";
import { invokeLLM } from "../_core/llm";

export const chatRouter = router({
  // Send a message and get AI response with note context
  sendMessage: protectedProcedure
    .input(
      z.object({
        noteId: z.number(),
        message: z.string().min(1).max(2000),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      // Get the note context
      const noteRows = await db
        .select()
        .from(notesTable)
        .where(
          and(
            eq(notesTable.id, input.noteId),
            eq(notesTable.userId, ctx.user.id)
          )
        )
        .limit(1);

      const note = noteRows[0];
      if (!note) {
        throw new Error("Note not found");
      }

      // Create system prompt with note context
      const systemPrompt = `You are a helpful assistant analyzing the user's notes. 
Here is the note content for context:

Title: ${note.title || "Untitled"}
Content: ${note.content}

Category: ${note.category}
Status: ${note.status}
${note.tags ? `Tags: ${note.tags}` : ""}

Please answer the user's question based on this note content. Be concise and helpful.`;

      // Call LLM with streaming
      const response = await invokeLLM({
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: input.message },
        ],
      });

      const assistantMessage =
        response.choices[0]?.message?.content || "No response generated";

      // Save user message to chat history
      const assistantMsg = assistantMessage as string;
      await db.insert(chatHistory).values({
        userId: ctx.user.id,
        recordingId: null,
        role: "user",
        message: input.message,
        metadata: JSON.stringify({ noteId: input.noteId }),
        createdAt: new Date(),
      });

      // Save assistant message to chat history
      await db.insert(chatHistory).values({
        userId: ctx.user.id,
        recordingId: null,
        role: "assistant",
        message: assistantMsg,
        metadata: JSON.stringify({ noteId: input.noteId }),
        createdAt: new Date(),
      });

      return {
        userMessage: input.message,
        assistantMessage: assistantMessage,
        timestamp: new Date(),
      };
    }),

  // Get chat history for a note
  getChatHistory: protectedProcedure
    .input(z.object({ noteId: z.number() }))
    .query(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      // Verify note belongs to user
      const noteRows = await db
        .select()
        .from(notesTable)
        .where(
          and(
            eq(notesTable.id, input.noteId),
            eq(notesTable.userId, ctx.user.id)
          )
        )
        .limit(1);

      if (noteRows.length === 0) {
        throw new Error("Note not found");
      }

      // Get chat history for this note
      const history = await db
        .select()
        .from(chatHistory)
        .where(eq(chatHistory.userId, ctx.user.id))
        .orderBy(desc(chatHistory.createdAt))
        .limit(100);

      // Filter by noteId from metadata
      const filteredHistory = history.filter((h) => {
        try {
          const metadata = h.metadata ? JSON.parse(h.metadata) : {};
          return metadata.noteId === input.noteId;
        } catch {
          return false;
        }
      });

      return filteredHistory.reverse();
    }),

  // Delete chat history for a note
  deleteChatHistory: protectedProcedure
    .input(z.object({ noteId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      // Verify note belongs to user
      const noteRows = await db
        .select()
        .from(notesTable)
        .where(
          and(
            eq(notesTable.id, input.noteId),
            eq(notesTable.userId, ctx.user.id)
          )
        )
        .limit(1);

      if (noteRows.length === 0) {
        throw new Error("Note not found");
      }

      // Get all chat history for this user
      const allHistory = await db
        .select()
        .from(chatHistory)
        .where(eq(chatHistory.userId, ctx.user.id));

      // Find IDs to delete based on noteId in metadata
      const idsToDelete = allHistory
        .filter((h) => {
          try {
            const metadata = h.metadata ? JSON.parse(h.metadata) : {};
            return metadata.noteId === input.noteId;
          } catch {
            return false;
          }
        })
        .map((h) => h.id);

      // Delete chat history entries
      for (const id of idsToDelete) {
        await db.delete(chatHistory).where(eq(chatHistory.id, id));
      }

      return { success: true, deletedCount: idsToDelete.length };
    }),

  // Export chat history as text
  exportChatAsText: protectedProcedure
    .input(z.object({ noteId: z.number() }))
    .query(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      // Verify note belongs to user
      const noteRows = await db
        .select()
        .from(notesTable)
        .where(
          and(
            eq(notesTable.id, input.noteId),
            eq(notesTable.userId, ctx.user.id)
          )
        )
        .limit(1);

      if (noteRows.length === 0) {
        throw new Error("Note not found");
      }

      const note = noteRows[0];

      // Get chat history for this note
      const history = await db
        .select()
        .from(chatHistory)
        .where(eq(chatHistory.userId, ctx.user.id))
        .orderBy(desc(chatHistory.createdAt))
        .limit(100);

      // Filter by noteId from metadata
      const filteredHistory = history.filter((h) => {
        try {
          const metadata = h.metadata ? JSON.parse(h.metadata) : {};
          return metadata.noteId === input.noteId;
        } catch {
          return false;
        }
      }).reverse();

      // Generate text content
      let textContent = `Chat History Export\n`;
      textContent += `================\n\n`;
      textContent += `Note: ${note.title || "Untitled"}\n`;
      textContent += `Exported: ${new Date().toLocaleString()}\n\n`;
      textContent += `---\n\n`;

      for (const msg of filteredHistory) {
        const timestamp = msg.createdAt ? new Date(msg.createdAt).toLocaleString() : "Unknown";
        const role = msg.role === "user" ? "You" : "Assistant";
        const messageText = typeof msg.message === "string" ? msg.message : JSON.stringify(msg.message);
        textContent += `[${timestamp}] ${role}:\n${messageText}\n\n`;
      }

      return {
        success: true,
        content: textContent,
        filename: `chat-export-${note.id}-${Date.now()}.txt`,
      };
    }),

  // Export chat history as PDF (HTML format)
  exportChatAsPDF: protectedProcedure
    .input(z.object({ noteId: z.number() }))
    .query(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      // Verify note belongs to user
      const noteRows = await db
        .select()
        .from(notesTable)
        .where(
          and(
            eq(notesTable.id, input.noteId),
            eq(notesTable.userId, ctx.user.id)
          )
        )
        .limit(1);

      if (noteRows.length === 0) {
        throw new Error("Note not found");
      }

      const note = noteRows[0];

      // Get chat history for this note
      const history = await db
        .select()
        .from(chatHistory)
        .where(eq(chatHistory.userId, ctx.user.id))
        .orderBy(desc(chatHistory.createdAt))
        .limit(100);

      // Filter by noteId from metadata
      const filteredHistory = history.filter((h) => {
        try {
          const metadata = h.metadata ? JSON.parse(h.metadata) : {};
          return metadata.noteId === input.noteId;
        } catch {
          return false;
        }
      }).reverse();

      // Generate HTML content for PDF
      let htmlContent = `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="UTF-8">
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; margin: 20px; }
            h1 { color: #333; border-bottom: 2px solid #007bff; padding-bottom: 10px; }
            .metadata { color: #666; font-size: 0.9em; margin-bottom: 20px; }
            .message { margin-bottom: 15px; padding: 10px; border-left: 3px solid #ddd; }
            .user { border-left-color: #007bff; background-color: #f0f7ff; }
            .assistant { border-left-color: #28a745; background-color: #f0fff4; }
            .timestamp { color: #999; font-size: 0.85em; margin-bottom: 5px; }
            .role { font-weight: bold; color: #333; }
          </style>
        </head>
        <body>
          <h1>Chat History</h1>
          <div class="metadata">
            <p><strong>Note:</strong> ${note.title || "Untitled"}</p>
            <p><strong>Exported:</strong> ${new Date().toLocaleString()}</p>
          </div>
      `;

      for (const msg of filteredHistory) {
        const timestamp = msg.createdAt ? new Date(msg.createdAt).toLocaleString() : "Unknown";
        const role = msg.role === "user" ? "You" : "Assistant";
        const messageText = typeof msg.message === "string" ? msg.message : JSON.stringify(msg.message);
        const messageClass = msg.role === "user" ? "user" : "assistant";
        htmlContent += `
          <div class="message ${messageClass}">
            <div class="timestamp">${timestamp}</div>
            <div class="role">${role}</div>
            <div>${messageText.replace(/\n/g, "<br>")}</div>
          </div>
        `;
      }

      htmlContent += `
        </body>
        </html>
      `;

      return {
        success: true,
        content: htmlContent,
        filename: `chat-export-${note.id}-${Date.now()}.html`,
      };
    }),
});
