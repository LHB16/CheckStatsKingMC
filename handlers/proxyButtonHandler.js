/**
 * handlers/proxyButtonHandler.js - Xử lý tương tác nút bấm Proxy5Stars trong DM Admin
 */

const {
  EmbedBuilder,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle
} = require('discord.js');
const proxy5stars = require('../helpers/proxy5starsHelper');
const proxyManager = require('../helpers/proxyManager');

async function syncWorkersSafe(queueDispatcher, reason) {
  if (queueDispatcher && typeof queueDispatcher.syncAllWorkersProxy === 'function') {
    return await queueDispatcher.syncAllWorkersProxy(reason);
  }
  return { total: 0, syncedCount: 0, failedCount: 0, missingDispatcher: true, details: [] };
}

async function resolveProxy5StarsId(targetToken) {
  if (!targetToken || targetToken === 'none') return { idproxy: null, localProxy: null, matched: null };

  if (targetToken.startsWith('id_')) {
    const idproxy = targetToken.slice(3);
    const list = await proxy5stars.listProxies({ idproxy }).catch(() => []);
    const matched = list[0] || null;
    let localProxy = null;
    if (matched) {
      const hostPort = String(matched.proxy_socks || matched.proxy || '').split(':').slice(0, 2).join(':');
      localProxy = (proxyManager.proxies || []).find(p => `${p.host}:${p.port}` === hostPort) || null;
    }
    return { idproxy, localProxy, matched };
  }

  if (targetToken.startsWith('local_')) {
    const localId = targetToken.slice(6);
    const localProxy = proxyManager.findProxy(localId);
    const matched = localProxy ? await proxy5stars.findMatchingProxy5Stars(localProxy) : null;
    return {
      idproxy: matched?.idproxy ? String(matched.idproxy) : null,
      localProxy,
      matched
    };
  }

  return { idproxy: targetToken, localProxy: null, matched: null };
}

function getPoolStatusFor5StarsItem(item) {
  const raw = String(item?.proxy_socks || item?.proxy || '').trim();
  const ipPort = raw.split(':').slice(0, 2).join(':');
  const settings = proxyManager.getSettings();
  const localProxy = (proxyManager.proxies || []).find(p => `${p.host}:${p.port}` === ipPort) || null;
  const isSharedActive = Boolean(localProxy && settings.mode === 'shared' && settings.sharedProxyId === localProxy.id);
  const inPool = Boolean(localProxy);

  let tag = '⚪ CHƯA VÀO POOL';
  if (isSharedActive) tag = '🟢 ĐANG DÙNG (POOL)';
  else if (inPool) tag = '🟡 TRONG POOL';

  return { ipPort, inPool, isSharedActive, localProxy, tag };
}

function buildProxyListComponents(items, { includeChangeMenu = false } = {}) {
  const limited = items.slice(0, 25);
  const rows = [];

  if (limited.length > 0) {
    const pickOptions = limited.map(item => {
      const { ipPort, tag } = getPoolStatusFor5StarsItem(item);
      return {
        label: `[${tag.replace(/^[^\s]+\s/, '')}] ${ipPort || 'N/A'} — ID ${item.idproxy}`.slice(0, 100),
        description: `${item.giao_thuc || 'N/A'} | Đơn ${item.ma_don} | ${item.san_pham || item.nhom} | Còn ${item.con_lai_ngay}d`.slice(0, 100),
        value: String(item.idproxy)
      };
    });

    rows.push(
      new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId('p5s_pick_proxy')
          .setPlaceholder('📥 Chọn 1 hoặc nhiều Proxy để THÊM VÀO POOL...')
          .setMinValues(1)
          .setMaxValues(Math.min(pickOptions.length, 25))
          .addOptions(pickOptions)
      )
    );

    if (includeChangeMenu) {
      const changeOptions = limited.map(item => {
        const { ipPort, tag } = getPoolStatusFor5StarsItem(item);
        return {
          label: `Đổi ID ${item.idproxy} (${ipPort || 'N/A'}) — ${tag.replace(/^[^\s]+\s/, '')}`.slice(0, 100),
          description: `Cấp mới cùng gói ${item.san_pham || item.nhom} (${item.giao_thuc || 'N/A'}) | Đơn ${item.ma_don}`.slice(0, 100),
          value: `id_${item.idproxy}`
        };
      });

      rows.push(
        new ActionRowBuilder().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId('p5s_pick_for_change')
            .setPlaceholder('🔄 Chọn 1 Proxy để ĐỔI PROXY MỚI (sẽ hỏi xác nhận)...')
            .setMinValues(1)
            .setMaxValues(1)
            .addOptions(changeOptions)
        )
      );
    }
  }

  rows.push(
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('p5s_search_modal')
        .setLabel('Tìm kiếm Proxy (ID / IP / Đơn)')
        .setEmoji('🔍')
        .setStyle(ButtonStyle.Secondary)
    )
  );

  return rows;
}

function buildSearchModal() {
  const modal = new ModalBuilder()
    .setCustomId('p5s_search_submit')
    .setTitle('🔍 Tìm kiếm Proxy trên Proxy5Stars');

  const queryInput = new TextInputBuilder()
    .setCustomId('query')
    .setLabel('Từ khóa (ID proxy, IP, Mã đơn, Giao thức)')
    .setPlaceholder('VD: 103.1.2.3 hoặc 12345 hoặc SOCKS5 (để trống = hiện tất cả)')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(100);

  modal.addComponents(new ActionRowBuilder().addComponents(queryInput));
  return modal;
}

async function sendChangeConfirmation(interaction, targetToken, { useEditReply = true } = {}) {
  const { idproxy, localProxy, matched } = await resolveProxy5StarsId(targetToken);
  if (!idproxy) {
    const msg = '❌ Không xác định được `idproxy` trên Proxy5Stars để đổi proxy mới.';
    if (useEditReply) await interaction.editReply(msg);
    else await interaction.reply({ content: msg, ephemeral: true });
    return;
  }

  const rawOld = matched?.proxy_socks || matched?.proxy || '';
  const oldIpPort = rawOld
    ? rawOld.split(':').slice(0, 2).join(':')
    : (localProxy ? `${localProxy.host}:${localProxy.port}` : 'N/A');
  const proto = matched?.giao_thuc || (localProxy?.protocol === 'http' ? 'HTTP' : 'SOCKS5');
  const productName = matched?.san_pham || matched?.nhom || 'Cùng gói hiện tại';
  const orderCode = matched?.ma_don || 'N/A';

  const confirmEmbed = new EmbedBuilder()
    .setTitle('⚠️ XÁC NHẬN ĐỔI PROXY MỚI')
    .setColor(0xf59e0b)
    .setDescription('Vui lòng kiểm tra kỹ thông tin proxy cũ sẽ bị thay thế và proxy mới sẽ được cấp:')
    .addFields(
      {
        name: '📤 Proxy cũ sẽ bị thu hồi & thay thế',
        value:
          `• **ID Proxy:** \`${idproxy}\` | **Mã đơn:** \`${orderCode}\`\n` +
          `• **IP:Port:** \`${oldIpPort}\` (${proto})\n` +
          `• **Trạng thái Pool:** ${localProxy ? '🟡 Đang nằm trong Pool' : '⚪ Chưa nằm trong Pool'}`,
        inline: false
      },
      {
        name: '📥 Proxy mới sẽ được cấp',
        value:
          `• Proxy5Stars sẽ cấp **1 Proxy mới** thuộc gói \`${productName}\` — giao thức \`${proto}\`.\n` +
          `• **Tự động vào Pool:** Có — Bot sẽ tự thêm proxy mới vào Pool, xóa proxy cũ khỏi Pool, cập nhật \`sharedProxyId\` (nếu dùng chế độ \`shared\`) và đồng bộ xuống toàn bộ Workers.`,
        inline: false
      }
    )
    .setFooter({ text: 'Thao tác này có thể phát sinh phí đổi trên Proxy5Stars và làm ngắt kết nối IP cũ.' });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`p5s_confirm_change_${targetToken}`)
      .setLabel('Xác nhận Đổi Proxy')
      .setEmoji('✅')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId('p5s_cancel')
      .setLabel('Hủy bỏ')
      .setEmoji('❌')
      .setStyle(ButtonStyle.Secondary)
  );

  const payload = { content: null, embeds: [confirmEmbed], components: [row] };
  if (useEditReply) {
    await interaction.editReply(payload);
  } else {
    await interaction.reply({ ...payload, ephemeral: true });
  }
}

const STATUS_PAGE_SIZE = 10;

function buildStatusPagePayload(balRes, list, requestedPage = 1) {
  const totalPages = Math.max(1, Math.ceil(list.length / STATUS_PAGE_SIZE));
  const page = Math.min(Math.max(1, Number(requestedPage) || 1), totalPages);
  const startIdx = (page - 1) * STATUS_PAGE_SIZE;
  const pageItems = list.slice(startIdx, startIdx + STATUS_PAGE_SIZE);

  const lines = pageItems.map((item, idx) => {
    const { ipPort, tag } = getPoolStatusFor5StarsItem(item);
    return `**#${startIdx + idx + 1}** ${tag} | ID \`${item.idproxy}\` | Đơn \`${item.ma_don}\` | \`${ipPort || 'N/A'}\` (${item.giao_thuc || 'N/A'}) — \`${item.trang_thai}\` (còn \`${item.con_lai_ngay}d\`)`;
  });

  const header = `💰 **Số dư hiện tại:** ${proxy5stars.formatVnd(balRes?.so_du)} | 📦 **Tổng số Proxy:** \`${list.length}\``;
  const listText = lines.length > 0 ? lines.join('\n') : '*Không có proxy nào trong tài khoản.*';
  let description = `${header}\n\n📋 **Danh sách đơn hàng (Trang ${page}/${totalPages}):**\n${listText}`;
  if (description.length > 4000) {
    description = `${description.slice(0, 3980)}\n...`;
  }

  const embed = new EmbedBuilder()
    .setTitle('📊 TÀI KHOẢN PROXY5STARS')
    .setColor(0x3b82f6)
    .setDescription(description)
    .setFooter({ text: `Trang ${page}/${totalPages} • Hiển thị ${pageItems.length}/${list.length} proxy` })
    .setTimestamp();

  const components = [];
  if (totalPages > 1) {
    components.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`p5s_status_page_${page - 1}`)
          .setLabel('Trang trước')
          .setEmoji('⬅️')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(page <= 1),
        new ButtonBuilder()
          .setCustomId(`p5s_status_page_${page}`)
          .setLabel(`Trang ${page}/${totalPages}`)
          .setEmoji('🔄')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`p5s_status_page_${page + 1}`)
          .setLabel('Trang sau')
          .setEmoji('➡️')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(page >= totalPages)
      )
    );
  }

  return { embeds: [embed], components };
}

/**
 * @param {import('discord.js').Interaction} interaction
 * @param {import('../queue-dispatcher') | null} queueDispatcher
 * @returns {Promise<boolean>}
 */
async function handleProxyButtons(interaction, queueDispatcher = null) {
  const isBtn = interaction.isButton && interaction.isButton();
  const isSelect = interaction.isStringSelectMenu && interaction.isStringSelectMenu();
  const isModal = interaction.isModalSubmit && interaction.isModalSubmit();
  if (!isBtn && !isSelect && !isModal) return false;

  const { customId } = interaction;
  if (!customId.startsWith('p5s_')) return false;

  const ADMIN_ID = (process.env.ADMIN_ID || '').trim();
  if (ADMIN_ID && interaction.user.id !== ADMIN_ID) {
    await interaction.reply({
      content: '❌ Chỉ Admin mới có quyền sử dụng bảng điều khiển Proxy5Stars.',
      ephemeral: true
    });
    return true;
  }

  // Mở Modal tìm kiếm ngay (không được deferReply trước showModal)
  if (isBtn && customId === 'p5s_search_modal') {
    await interaction.showModal(buildSearchModal());
    return true;
  }

  // Hủy xác nhận nhanh trên tin nhắn ephemeral
  if (isBtn && customId === 'p5s_cancel') {
    await interaction.update({
      content: '🚫 Đã hủy thao tác.',
      embeds: [],
      components: []
    });
    return true;
  }

  const isConfirmAction = isBtn && customId.startsWith('p5s_confirm_');
  const isStatusPageAction = isBtn && customId.startsWith('p5s_status_page_');
  if (isConfirmAction || isStatusPageAction) {
    await interaction.deferUpdate();
  } else {
    await interaction.deferReply({ ephemeral: true });
  }

  try {
    // 0a. Xử lý Submit Modal Tìm kiếm Proxy
    if (isModal && customId === 'p5s_search_submit') {
      const query = (interaction.fields.getTextInputValue('query') || '').trim().toLowerCase();
      const list = await proxy5stars.listProxies();
      const running = list.filter(p => !p.trang_thai || p.trang_thai === 'dang_chay');

      const filtered = query
        ? running.filter(item => {
            const haystack = [
              item.idproxy,
              item.ma_don,
              item.proxy,
              item.proxy_socks,
              item.giao_thuc,
              item.san_pham,
              item.nhom
            ]
              .map(v => String(v || '').toLowerCase())
              .join(' ');
            return haystack.includes(query);
          })
        : running;

      if (filtered.length === 0) {
        await interaction.editReply({
          content: `⚠️ Không tìm thấy proxy đang hoạt động nào khớp với từ khóa \`${query}\`.`,
          components: buildProxyListComponents([], { includeChangeMenu: false })
        });
        return true;
      }

      const previewLines = filtered.slice(0, 15).map((item, idx) => {
        const { ipPort, tag } = getPoolStatusFor5StarsItem(item);
        return `**#${idx + 1}** ${tag} | ID \`${item.idproxy}\` | \`${ipPort || 'N/A'}\` (${item.giao_thuc || 'N/A'}) | Đơn \`${item.ma_don}\` — còn \`${item.con_lai_ngay}d\``;
      });

      const embed = new EmbedBuilder()
        .setTitle(`🔍 KẾT QUẢ TÌM KIẾM PROXY${query ? `: "${query}"` : ' (TẤT CẢ)'}`)
        .setColor(0x3b82f6)
        .setDescription(
          `Tìm thấy **${filtered.length}** proxy đang hoạt động` +
          (filtered.length > 25 ? ' *(Menu hiển thị tối đa 25 mục đầu, hãy nhập từ khóa cụ thể hơn nếu cần)*.' : '.') +
          `\n\n${previewLines.join('\n')}`
        )
        .setFooter({ text: 'Menu 1: Thêm vào Pool | Menu 2: Chọn 1 Proxy để Đổi Proxy mới (có bước xác nhận).' });

      await interaction.editReply({
        embeds: [embed],
        components: buildProxyListComponents(filtered, { includeChangeMenu: true })
      });
      return true;
    }

    // 0b. Xử lý khi Admin chọn Proxy từ Dropdown Menu (chỉ thêm đúng proxy đã chọn vào Pool)
    if (isSelect && customId === 'p5s_pick_proxy') {
      const selectedIds = interaction.values || [];
      if (selectedIds.length === 0) {
        await interaction.editReply('⚠️ Bạn chưa chọn proxy nào.');
        return true;
      }

      const allList = await proxy5stars.listProxies();
      const chosenItems = allList.filter(item => selectedIds.includes(String(item.idproxy)));
      const proxyStrings = [];

      for (const item of chosenItems) {
        const formatted = proxy5stars.formatProxyStringFrom5Stars(item);
        if (formatted) {
          proxyStrings.push(formatted);
          await proxy5stars.addSelectedProxyId(item.idproxy);
        }
      }

      if (proxyStrings.length === 0) {
        await interaction.editReply('❌ Không thể định dạng proxy đã chọn để thêm vào Pool.');
        return true;
      }

      const addRes = await proxyManager.addProxies({
        proxies: proxyStrings,
        label: 'Proxy5Stars'
      });
      const syncRes = await syncWorkersSafe(queueDispatcher, 'Thêm Proxy đã chọn từ Proxy5Stars');
      const syncNote = syncRes.missingDispatcher
        ? '⚠️ Chưa có `queueDispatcher` đang chạy để đồng bộ xuống Worker.'
        : `• Đã đồng bộ tới **${syncRes.syncedCount}/${syncRes.total}** Worker.`;

      await interaction.editReply(
        `✅ **Đã thêm ${proxyStrings.length} Proxy bạn chọn vào Pool (giữ nguyên các proxy cũ):**\n` +
        `• ID đã chọn: ${chosenItems.map(i => `\`${i.idproxy}\``).join(', ')}\n` +
        `• Thêm mới: **${addRes.addedCount}** | Cập nhật: **${addRes.updatedCount}**\n` +
        syncNote
      );
      return true;
    }

    // 0c. Chọn 1 Proxy từ kết quả tìm kiếm để Đổi Proxy mới (hiện xác nhận trước)
    if (isSelect && customId === 'p5s_pick_for_change') {
      const targetToken = interaction.values?.[0];
      if (!targetToken) {
        await interaction.editReply('⚠️ Bạn chưa chọn proxy nào để đổi.');
        return true;
      }
      await sendChangeConfirmation(interaction, targetToken, { useEditReply: true });
      return true;
    }

    // 1. Kiểm tra số dư & danh sách đơn hàng Proxy5Stars (có phân trang)
    if (customId === 'p5s_status' || customId.startsWith('p5s_status_page_')) {
      const requestedPage = customId.startsWith('p5s_status_page_')
        ? parseInt(customId.replace('p5s_status_page_', ''), 10) || 1
        : 1;

      const [balRes, list] = await Promise.all([
        proxy5stars.getBalance(),
        proxy5stars.listProxies()
      ]);

      await interaction.editReply(buildStatusPagePayload(balRes, list, requestedPage));
      return true;
    }

    // 2. Mở Dropdown chọn Proxy cụ thể từ Proxy5Stars để thêm vào Pool (kèm nút Tìm kiếm)
    if (customId === 'p5s_select_menu') {
      const list = await proxy5stars.listProxies();
      const running = list.filter(p => !p.trang_thai || p.trang_thai === 'dang_chay');
      if (running.length === 0) {
        await interaction.editReply('⚠️ Không tìm thấy proxy nào đang hoạt động (`dang_chay`) trên Proxy5Stars.');
        return true;
      }

      const extraNote = running.length > 25
        ? `\n⚠️ Hiện có **${running.length}** proxy — menu hiển thị 25 proxy đầu. Dùng nút **🔍 Tìm kiếm Proxy** bên dưới để lọc nhanh theo IP / ID / Mã đơn.`
        : '';

      await interaction.editReply({
        content: `📥 **Chọn Proxy từ tài khoản Proxy5Stars** (chỉ các proxy bạn chọn mới được thêm vào Pool hiện tại):${extraNote}`,
        components: buildProxyListComponents(running, { includeChangeMenu: true })
      });
      return true;
    }

    // 2b. Bật / Tắt Tự động gia hạn phía Bot
    if (customId === 'p5s_autorenew_toggle') {
      const cfg = await proxy5stars.loadConfig();
      const nextState = !cfg.autoRenewEnabled;
      await proxy5stars.saveConfig({ autoRenewEnabled: nextState });

      try {
        const settings = proxyManager.getSettings();
        const targetProxy = settings.sharedProxyId
          ? proxyManager.findProxy(settings.sharedProxyId)
          : (proxyManager.proxies[0] || null);
        const payload = await proxy5stars.buildProxyAlertPayload({
          event: 'panel',
          proxy: targetProxy ? proxyManager.serializeProxySafe(targetProxy) : null,
          mode: settings.mode
        });
        await interaction.message.edit(payload).catch(() => {});
      } catch (_) {}

      await interaction.editReply(
        nextState
          ? `🟢 Đã **BẬT** tự động gia hạn (+1 ngày) cho \`${(cfg.selectedProxyIds || []).length}\` proxy đã chọn khi sắp hết hạn (≤ ${cfg.autoRenewThresholdHours || 6} giờ).`
          : '⚪ Đã **TẮT** tự động gia hạn phía Bot.'
      );
      return true;
    }

    // 3. Test lại Proxy hiện tại
    if (customId.startsWith('p5s_test_')) {
      const localId = customId.replace('p5s_test_', '').trim();
      if (localId && localId !== 'all') {
        const res = await proxyManager.testProxy(localId, null, null, {
          source: 'discord_button',
          notifyOnFail: false,
          notifyOnRecover: false
        });
        const statusText = res.success
          ? `🟢 **ONLINE** — Độ trễ: \`${res.latency} ms\``
          : `🔴 **LỖI** — \`${res.error || 'Không thể kết nối'}\``;
        await interaction.editReply(`🩺 Kết quả kiểm tra \`${res.proxy?.maskedUrl || localId}\`: ${statusText}`);
      } else {
        const results = await proxyManager.testAllProxies(null, null, 5, {
          source: 'discord_button',
          notifyOnFail: false,
          notifyOnRecover: false
        });
        const onlineCount = results.filter(r => r.success).length;
        await interaction.editReply(`🩺 Đã kiểm tra **${results.length}** Proxy: **${onlineCount}** Online | **${results.length - onlineCount}** Lỗi.`);
      }
      return true;
    }

    // 4a. Hỏi xác nhận Gia hạn Proxy (+1 ngày hoặc +7 ngày)
    if (customId.startsWith('p5s_renew_')) {
      const parts = customId.split('_');
      const days = parseInt(parts[2], 10) || 1;
      const targetToken = parts.slice(3).join('_');
      const [{ idproxy, matched }, balRes] = await Promise.all([
        resolveProxy5StarsId(targetToken),
        proxy5stars.getBalance().catch(() => null)
      ]);

      if (!idproxy) {
        await interaction.editReply('❌ Không xác định được `idproxy` trên Proxy5Stars để gia hạn. Hãy dùng nút **Chọn Proxy vào Pool** hoặc kiểm tra lệnh `!p5s list`.');
        return true;
      }

      const raw = matched?.proxy_socks || matched?.proxy || '';
      const ipPort = raw ? raw.split(':').slice(0, 2).join(':') : 'N/A';

      const confirmEmbed = new EmbedBuilder()
        .setTitle(`⏳ XÁC NHẬN GIA HẠN PROXY (+${days} NGÀY)`)
        .setColor(0x22c55e)
        .setDescription('Thao tác này sẽ **trừ tiền trực tiếp** từ số dư tài khoản Proxy5Stars của bạn.')
        .addFields(
          { name: '🆔 ID Proxy', value: `\`${idproxy}\``, inline: true },
          { name: '🌐 IP:Port', value: `\`${ipPort}\``, inline: true },
          { name: '📦 Mã đơn', value: `\`${matched?.ma_don || 'N/A'}\``, inline: true },
          { name: '📅 Thời gian thêm', value: `**+${days} ngày**`, inline: true },
          { name: '💰 Số dư hiện tại', value: `**${proxy5stars.formatVnd(balRes?.so_du)}**`, inline: true }
        );

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`p5s_confirm_renew_${days}_${targetToken}`)
          .setLabel(`Xác nhận Gia hạn +${days} ngày`)
          .setEmoji('✅')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId('p5s_cancel')
          .setLabel('Hủy bỏ')
          .setEmoji('❌')
          .setStyle(ButtonStyle.Secondary)
      );

      await interaction.editReply({ embeds: [confirmEmbed], components: [row] });
      return true;
    }

    // 4b. Thực thi Gia hạn sau khi Admin xác nhận
    if (customId.startsWith('p5s_confirm_renew_')) {
      const parts = customId.split('_');
      // p5s_confirm_renew_<days>_<targetToken>
      const days = parseInt(parts[3], 10) || 1;
      const targetToken = parts.slice(4).join('_');
      const { idproxy } = await resolveProxy5StarsId(targetToken);

      if (!idproxy) {
        await interaction.editReply({
          content: '❌ Không xác định được `idproxy` trên Proxy5Stars để gia hạn.',
          embeds: [],
          components: []
        });
        return true;
      }

      const res = await proxy5stars.renewProxy({ idproxy, ngay: days });
      await interaction.editReply({
        content:
          `✅ **Đã gia hạn Proxy ID \`${idproxy}\` thêm \`${days} ngày\`!**\n` +
          `• Phản hồi: \`${res.comen || 'Thành công'}\`\n` +
          `• Phí dự kiến: **${proxy5stars.formatVnd(res.phi_du_kien)}**`,
        embeds: [],
        components: []
      });
      return true;
    }

    // 5a. Hỏi xác nhận Đổi Proxy mới
    if (customId.startsWith('p5s_change_')) {
      const targetToken = customId.replace('p5s_change_', '');
      await sendChangeConfirmation(interaction, targetToken, { useEditReply: true });
      return true;
    }

    // 5b. Thực thi Đổi Proxy mới (doi_proxy) và tự cập nhật vào ProxyManager + đồng bộ Worker
    if (customId.startsWith('p5s_confirm_change_')) {
      const targetToken = customId.replace('p5s_confirm_change_', '');
      const { idproxy, localProxy, matched } = await resolveProxy5StarsId(targetToken);

      if (!idproxy) {
        await interaction.editReply({
          content: '❌ Không xác định được `idproxy` trên Proxy5Stars để đổi proxy mới.',
          embeds: [],
          components: []
        });
        return true;
      }

      const changeRes = await proxy5stars.changeProxy({
        idproxy,
        giao_thuc: matched?.giao_thuc || (localProxy?.protocol === 'http' ? 'HTTP' : 'SOCKS5')
      });

      let newProxyInfoText = '';
      if (changeRes?.ma_doi) {
        let newItem = null;
        let newStr = '';
        const retryDelays = [1500, 2000, 2500];

        for (const delayMs of retryDelays) {
          await new Promise(r => setTimeout(r, delayMs));
          const newItems = await proxy5stars.listProxies({ ma_doi: changeRes.ma_doi }).catch(() => []);
          if (newItems[0]) {
            const candidate = proxy5stars.formatProxyStringFrom5Stars(newItems[0]);
            if (candidate) {
              newItem = newItems[0];
              newStr = candidate;
              break;
            }
          }
        }

        if (newStr) {
          const addRes = await proxyManager.addProxies({
            proxies: [newStr],
            label: localProxy?.label || 'Proxy5Stars'
          });
          const addedProxy = addRes.added?.[0] || addRes.updated?.[0] || null;
          const settings = proxyManager.getSettings();

          if (addedProxy && settings.mode === 'shared' && (!localProxy || settings.sharedProxyId === localProxy.id)) {
            await proxyManager.updateSettings({ sharedProxyId: addedProxy.id });
          }
          if (localProxy && localProxy.id && (!addedProxy || localProxy.id !== addedProxy.id)) {
            await proxyManager.removeProxy(localProxy.id).catch(() => {});
          }
          if (newItem?.idproxy) {
            await proxy5stars.replaceSelectedProxyId(idproxy, newItem.idproxy).catch(() => {});
          }

          const syncRes = await syncWorkersSafe(queueDispatcher, 'Đổi Proxy mới từ Proxy5Stars');
          const syncNote = syncRes.missingDispatcher
            ? '⚠️ Chưa có `queueDispatcher` đang chạy để đồng bộ xuống Worker.'
            : `• Đã đồng bộ tới **${syncRes.syncedCount}/${syncRes.total}** Worker.`;

          newProxyInfoText =
            `\n• Proxy mới (ID \`${newItem?.idproxy || 'N/A'}\`): \`${addedProxy?.maskedUrl || newStr}\` *(đã tự động vào Pool)*` +
            `\n${syncNote}`;
        } else {
          newProxyInfoText =
            `\n⚠️ Proxy5Stars chưa trả về IP mới ngay sau khi đổi (Mã đổi \`${changeRes.ma_doi}\`). Vui lòng bấm **Chọn Proxy vào Pool** hoặc **Tìm kiếm Proxy** sau vài giây để cập nhật vào Pool.`;
        }
      }

      await interaction.editReply({
        content:
          `✅ **Đã hoàn tất đổi Proxy mới cho ID \`${idproxy}\`!**\n` +
          `• Mã đổi: \`${changeRes.ma_doi || 'N/A'}\` | Phí dự kiến: **${proxy5stars.formatVnd(changeRes.phi_du_kien)}**\n` +
          `• Ghi chú: \`${changeRes.comen || 'Thành công'}\`${newProxyInfoText}`,
        embeds: [],
        components: []
      });
      return true;
    }

    // 6a. Hỏi xác nhận Xoay IP ngay (nếu proxy có key_xoay)
    if (customId.startsWith('p5s_rotateip_')) {
      const idproxy = customId.replace('p5s_rotateip_', '').trim();
      const list = await proxy5stars.listProxies({ idproxy });
      const item = list[0];
      if (!item || !item.key_xoay) {
        await interaction.editReply('⚠️ Proxy này không hỗ trợ `key_xoay` để xoay IP tức thì.');
        return true;
      }

      const raw = item.proxy_socks || item.proxy || '';
      const ipPort = raw ? raw.split(':').slice(0, 2).join(':') : 'N/A';

      const confirmEmbed = new EmbedBuilder()
        .setTitle('⚡ XÁC NHẬN XOAY IP NGAY')
        .setColor(0xf59e0b)
        .setDescription('Xoay IP tức thì sẽ làm ngắt kết nối tạm thời của các bot đang dùng IP này.')
        .addFields(
          { name: '🆔 ID Proxy', value: `\`${idproxy}\``, inline: true },
          { name: '🌐 IP:Port hiện tại', value: `\`${ipPort}\``, inline: true },
          { name: '📦 Mã đơn', value: `\`${item.ma_don || 'N/A'}\``, inline: true }
        );

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`p5s_confirm_rotateip_${idproxy}`)
          .setLabel('Xác nhận Xoay IP')
          .setEmoji('⚡')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId('p5s_cancel')
          .setLabel('Hủy bỏ')
          .setEmoji('❌')
          .setStyle(ButtonStyle.Secondary)
      );

      await interaction.editReply({ embeds: [confirmEmbed], components: [row] });
      return true;
    }

    // 6b. Thực thi Xoay IP ngay sau khi Admin xác nhận
    if (customId.startsWith('p5s_confirm_rotateip_')) {
      const idproxy = customId.replace('p5s_confirm_rotateip_', '').trim();
      const list = await proxy5stars.listProxies({ idproxy });
      const item = list[0];
      if (!item || !item.key_xoay) {
        await interaction.editReply({
          content: '⚠️ Proxy này không hỗ trợ `key_xoay` để xoay IP tức thì.',
          embeds: [],
          components: []
        });
        return true;
      }
      const rotRes = await proxy5stars.rotateKeyXoay(item.key_xoay);
      await interaction.editReply({
        content: `⚡ **Đã gửi lệnh xoay IP cho Proxy \`${idproxy}\`:**\n\`\`\`json\n${JSON.stringify(rotRes, null, 2).slice(0, 800)}\n\`\`\``,
        embeds: [],
        components: []
      });
      return true;
    }

    return false;
  } catch (err) {
    console.error('[ProxyButtonHandler] Lỗi xử lý nút:', err);
    await interaction.editReply({
      content: `❌ **Thao tác thất bại:** ${err.message}`,
      embeds: [],
      components: []
    }).catch(() => {});
    return true;
  }
}

module.exports = {
  handleProxyButtons
};
