/**
 * helpers/messageIntentHelper.js
 * Phân tích chính xác tin nhắn Discord có thực sự gọi lệnh hợp lệ của Bot hay không
 * trước khi thực hiện các kiểm tra giới hạn server / thành viên (membership/whitelist/blacklist).
 */

const GAME_COMMANDS = [
  'stats',
  'order',
  'bal',
  'ah',
  'amethyst',
  'online',
  'ping',
  'help',
  'lb',
  'donate',
  'bounty',
  'item'
];

const AI_COMMANDS = ['ai', 'chat'];
const MATH_COMMANDS = ['math', 'calc', 'tinh'];

const ADMIN_COMMANDS = [
  'help',
  'status',
  'worker',
  'workers',
  'proxy',
  'proxies',
  'proxy5stars',
  'p5s',
  'admin',
  'restart',
  'mode',
  'render',
  'toggle',
  'ai',
  'tracker',
  'track',
  'theodoi',
  'master',
  'failover',
  'wispbyte',
  'bothost',
  'bh',
  'thongke',
  'access',
  'channel',
  'role',
  'ban',
  'unban',
  'banlist',
  'bans'
];

/**
 * Phân tích ý định gọi bot từ nội dung tin nhắn đã trim.
 *
 * @param {string} rawText Nội dung tin nhắn
 * @param {object} options
 * @param {boolean} [options.isDirectMessage=false]
 * @param {boolean} [options.isAiChatEnabled=false]
 * @param {(expr: string) => boolean} [options.isMathExpression]
 * @returns {{
 *   kind: 'none' | 'admin' | 'game' | 'ai' | 'ai_disabled_ignored' | 'ai_disabled_dm' | 'math_explicit' | 'math_auto',
 *   isCallingBot: boolean,
 *   commandName?: string,
 *   commandArgs?: string[],
 *   argStr?: string,
 *   promptText?: string,
 *   expression?: string,
 *   showPrefixTip?: boolean
 * }}
 */
function detectMessageIntent(rawText, options = {}) {
  const {
    isDirectMessage = false,
    isAiChatEnabled = false,
    isMathExpression = () => false
  } = options;

  const cleanText = String(rawText || '').trim();
  if (!cleanText) {
    return { kind: 'none', isCallingBot: false };
  }

  // 1. Lệnh Admin bắt đầu bằng '!' (giữ nguyên tương thích cho Admin)
  if (cleanText.startsWith('!')) {
    const adminArgs = cleanText.slice(1).trim().split(/\s+/).filter(Boolean);
    const adminCmd = adminArgs.shift()?.toLowerCase() || '';
    if (ADMIN_COMMANDS.includes(adminCmd)) {
      return {
        kind: 'admin',
        isCallingBot: false,
        commandName: adminCmd,
        commandArgs: adminArgs
      };
    }
  }

  // 2. Lệnh người dùng có tiền tố '?' — tên lệnh phải viết liền ngay sau '?' (không nhận '?' trống, '???', '? ai đó', ...)
  if (cleanText.startsWith('?')) {
    const prefixMatch = cleanText.match(/^\?([a-zA-Z0-9]+)(?:\s+([\s\S]*))?$/);
    if (prefixMatch) {
      const cmd = prefixMatch[1].toLowerCase();
      const rawRest = (prefixMatch[2] || '').trim();
      const cmdArgs = rawRest ? rawRest.split(/\s+/) : [];

      if (GAME_COMMANDS.includes(cmd)) {
        return {
          kind: 'game',
          isCallingBot: true,
          commandName: cmd,
          commandArgs: cmdArgs,
          argStr: rawRest,
          showPrefixTip: !isDirectMessage
        };
      }

      if (AI_COMMANDS.includes(cmd)) {
        if (isAiChatEnabled) {
          return {
            kind: 'ai',
            isCallingBot: true,
            commandName: cmd,
            promptText: rawRest
          };
        }
        return {
          kind: isDirectMessage ? 'ai_disabled_dm' : 'ai_disabled_ignored',
          isCallingBot: false,
          commandName: cmd,
          promptText: rawRest
        };
      }

      if (MATH_COMMANDS.includes(cmd)) {
        return {
          kind: 'math_explicit',
          isCallingBot: true,
          commandName: cmd,
          expression: rawRest
        };
      }
    }

    // Tự động nhận dạng phép tính toán học có tiền tố '?' (VD: ?12*2, ? 12*2, ?(15+5)*2, ?2x3)
    const mathCandidate = cleanText.slice(1).trim();
    if (mathCandidate && isMathExpression(mathCandidate)) {
      return {
        kind: 'math_auto',
        isCallingBot: true,
        expression: mathCandidate
      };
    }

    return { kind: 'none', isCallingBot: false };
  }

  // 3. Tin nhắn riêng (DM) không có tiền tố '?' (VD: stats BinhLH, bal BinhLH, ai ..., math 1+1, 12*2)
  if (isDirectMessage) {
    const dmMatch = cleanText.match(/^([a-zA-Z0-9]+)(?:\s+([\s\S]*))?$/);
    if (dmMatch) {
      const firstWord = dmMatch[1].toLowerCase();
      const rawRest = (dmMatch[2] || '').trim();
      const cmdArgs = rawRest ? rawRest.split(/\s+/) : [];

      if (GAME_COMMANDS.includes(firstWord)) {
        return {
          kind: 'game',
          isCallingBot: true,
          commandName: firstWord,
          commandArgs: cmdArgs,
          argStr: rawRest,
          showPrefixTip: false
        };
      }

      if (AI_COMMANDS.includes(firstWord)) {
        if (isAiChatEnabled) {
          return {
            kind: 'ai',
            isCallingBot: true,
            commandName: firstWord,
            promptText: rawRest
          };
        }
        return {
          kind: 'ai_disabled_dm',
          isCallingBot: false,
          commandName: firstWord,
          promptText: rawRest
        };
      }

      if (MATH_COMMANDS.includes(firstWord)) {
        return {
          kind: 'math_explicit',
          isCallingBot: true,
          commandName: firstWord,
          expression: rawRest
        };
      }
    }

    if (isMathExpression(cleanText)) {
      return {
        kind: 'math_auto',
        isCallingBot: true,
        expression: cleanText
      };
    }
  }

  return { kind: 'none', isCallingBot: false };
}

module.exports = {
  GAME_COMMANDS,
  AI_COMMANDS,
  MATH_COMMANDS,
  ADMIN_COMMANDS,
  detectMessageIntent
};
