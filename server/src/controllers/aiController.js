const Book = require('../models/Book');

// Tự động nạp Redis Client từ cấu hình hệ thống
let redisClient;
try {
  const redisModule = require('../config/redis');
  redisClient = redisModule.redisClient || redisModule.client || redisModule;
} catch (err) {
  console.warn('Không thể nạp Redis Client, hệ thống sẽ chạy ở chế độ không Cache:', err.message);
}

// Danh sách model được Google hỗ trợ, tự động thử lần lượt nếu gặp lỗi
const GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.0-flash'
];

// Hàm gọi Gemini API kèm cơ chế tự động thử lại (retry) khi quá tải 503 và chuyển model dự phòng
async function callGeminiWithFallback(apiKey, promptText, maxOutputTokens = 400) {
  let lastResponse = null;
  let lastData = null;

  for (const modelName of GEMINI_MODELS) {
    // Thử tối đa 2 lần cho mỗi model nếu gặp lỗi quá tải tạm thời (503)
    for (let attempt = 1; attempt <= 2; attempt++) {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: promptText }] }],
            generationConfig: {
              maxOutputTokens,
              temperature: 0.7
            }
          })
        }
      );

      const data = await response.json();
      if (response.ok) {
        return { ok: true, data, modelUsed: modelName };
      }

      lastResponse = response;
      lastData = data;

      // Nếu lỗi 503 (quá tải tạm thời) ở lần 1 thì đợi 1.5s rồi thử lại
      if (response.status === 503 && attempt === 1) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      break;
    }

    // Nếu lỗi do khóa API không hợp lệ thì dừng luôn, còn lại chuyển sang model kế tiếp
    if (lastResponse?.status === 401 || lastResponse?.status === 403) {
      break;
    }
    console.warn(`⚠️ Chuyển từ ${modelName} sang model dự phòng tiếp theo...`);
  }

  return { ok: false, response: lastResponse, data: lastData };
}

// Hàm dùng chung xử lý lỗi phản hồi từ Gemini API
function handleGeminiApiError(res, response, data, fallbackMessage) {
  console.error('Lỗi từ Gemini API:', data?.error);
  const rawMessage = data?.error?.message || '';
  const lowerMessage = rawMessage.toLowerCase();

  if (lowerMessage.includes('location is not supported')) {
    return res.status(503).json({
      success: false,
      message: 'Dịch vụ AI hiện không khả dụng tại khu vực máy chủ đang triển khai.'
    });
  }

  if (response?.status === 503 || lowerMessage.includes('high demand') || lowerMessage.includes('overloaded')) {
    return res.status(503).json({
      success: false,
      message: 'Máy chủ AI đang có lượng truy cập cao tạm thời. Bạn vui lòng bấm thử lại sau vài giây nhé.'
    });
  }

  if (response?.status === 429 || lowerMessage.includes('quota') || lowerMessage.includes('rate limit')) {
    return res.status(429).json({
      success: false,
      message: 'Hệ thống AI đang quá tải lượt truy vấn. Bạn vui lòng đợi ít giây rồi thử lại nhé.'
    });
  }

  return res.status(response?.status || 500).json({
    success: false,
    message: rawMessage || fallbackMessage
  });
}

// 1. Tóm tắt sách (Bộ nhớ đệm Redis - 0 Token cho các lần gọi lặp lại)
exports.summarizeBook = async (req, res) => {
  try {
    const { bookId } = req.body;
    if (!bookId) {
      return res.status(400).json({ success: false, message: 'Thiếu mã định danh sách (bookId)' });
    }

    const cacheKey = `summary:book:${bookId}`;

    // ========================================================
    // ⚡ BƯỚC 1: KIỂM TRA BỘ NHỚ ĐỆM REDIS
    // ========================================================
    if (redisClient) {
      try {
        const cachedSummary = await redisClient.get(cacheKey);
        if (cachedSummary) {
          console.log(`⚡ [REDIS CACHE HIT] Lấy tóm tắt từ Redis cho sách: ${bookId}`);
          return res.status(200).json({
            success: true,
            summary: cachedSummary,
            cached: true
          });
        }
      } catch (redisErr) {
        console.warn('Lỗi khi đọc từ Redis:', redisErr.message);
      }
    }

    // ========================================================
    // BƯỚC 2: TRUY VẤN MONGODB NẾU CHƯA CÓ TRONG REDIS
    // ========================================================
    const book = await Book.findById(bookId).select('title author chapters description');
    if (!book) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy tác phẩm' });
    }

    let contentSample = '';
    if (book.chapters && book.chapters.length > 0) {
      contentSample = book.chapters
        .slice(0, 2)
        .map((ch, idx) => `[Chương ${idx + 1}: ${ch.title || ''}]\n${(ch.content || ch.description || '').slice(0, 500)}`)
        .join('\n\n');
    } else {
      contentSample = (book.description || 'Không có mô tả chi tiết.').slice(0, 800);
    }

    const promptText = `Bạn là trợ lý ảo của thư viện số Librify.
Hãy tóm tắt tác phẩm sau một cách hấp dẫn, súc tích trong 3 đến 5 gạch đầu dòng ngắn gọn và nêu bật thông điệp chính:

Tên sách: "${book.title}"
Tác giả: ${book.author?.name || book.author || 'Chưa rõ'}
Nội dung tiêu biểu:
${contentSample}`;

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ success: false, message: 'Chưa cấu hình GEMINI_API_KEY trên máy chủ' });
    }

    const result = await callGeminiWithFallback(apiKey, promptText, 400);
    if (!result.ok) {
      return handleGeminiApiError(res, result.response, result.data, 'Dịch vụ AI đang bận, vui lòng thử lại sau.');
    }

    const summary = result.data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (!summary) {
      return res.status(502).json({
        success: false,
        message: 'Không nhận được nội dung tóm tắt hợp lệ từ dịch vụ AI.'
      });
    }

    // ========================================================
    // 💾 BƯỚC 3: LƯU VÀO REDIS (Hạn lưu trữ: 7 ngày = 604800 giây)
    // ========================================================
    if (redisClient) {
      try {
        await redisClient.set(cacheKey, summary, { EX: 60 * 60 * 24 * 7 });
        console.log(`💾 [REDIS CACHED] Đã lưu tóm tắt vào Redis key: ${cacheKey} (Model: ${result.modelUsed})`);
      } catch (saveRedisErr) {
        console.warn('Lỗi khi ghi dữ liệu vào Redis:', saveRedisErr.message);
      }
    }

    return res.status(200).json({
      success: true,
      summary,
      cached: false
    });
  } catch (error) {
    console.error('Lỗi controller summarizeBook:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Lỗi xử lý tóm tắt phía máy chủ'
    });
  }
};

// 2. Chatbot tư vấn sách
exports.chatWithAssistant = async (req, res) => {
  try {
    const { message } = req.body;
    if (!message || !message.trim()) {
      return res.status(400).json({ success: false, message: 'Nội dung tin nhắn không được để trống' });
    }

    const books = await Book.find({ is_published: true })
      .select('title author categories')
      .limit(30)
      .lean();

    const bookCatalog = books
      .map((b) => `- "${b.title}" (Tác giả: ${b.author?.name || b.author || 'Chưa rõ'}, Thể loại: ${(b.categories || []).join(', ')})`)
      .join('\n');

    const promptText = `Bạn là Trợ lý Thủ thư thông thái của thư viện số Librify.
Danh mục sách hiện có trong hệ thống:
${bookCatalog}

Câu hỏi của độc giả: "${message}"

Hãy trả lời lịch sự, thân thiện bằng tiếng Việt tự nhiên và ưu tiên gợi ý các cuốn sách thực tế có trong danh mục trên.`;

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ success: false, message: 'Chưa cấu hình GEMINI_API_KEY trên máy chủ' });
    }

    const result = await callGeminiWithFallback(apiKey, promptText, 500);
    if (!result.ok) {
      return handleGeminiApiError(res, result.response, result.data, 'Trợ lý AI đang bận, bạn thử lại sau ít giây nhé.');
    }

    const reply = result.data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (!reply) {
      return res.status(502).json({
        success: false,
        message: 'Rất tiếc, trợ lý AI chưa thể phản hồi lúc này.'
      });
    }

    return res.status(200).json({
      success: true,
      reply
    });
  } catch (error) {
    console.error('Lỗi controller chatWithAssistant:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Lỗi máy chủ khi xử lý chat'
    });
  }
};