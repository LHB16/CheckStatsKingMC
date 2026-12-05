/**
 * handlers/proxyButtonHandler.js - Xử lý tương tác nút bấm Proxy5Stars trong DM Admin
 */

const { EmbedBuilder } = require('discord.js');
const proxy5stars = require('../helpers/proxy5starsHelper');
const proxyManager = require('../helpers/proxyManager');
const queueDispatcher = require('../queue-dispatcher');

async function resolveProxy5StarsId(targetToken) {
  if (!targetToken || targetToken === 'none') return { idproxy: null, localProxy: null, matched: null };

  if (targetToken.startsWith('id_')) {
    const idproxy = targetToken.slice(3);
    const list = await proxy5stars.listProxies({ idproxy }).catch(() => []);
    const matched = list[0] || null;
    return { idproxy, localProxy: null, matched };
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

/**
 * @param {import('discord.js').Interaction} interaction
 * @returns {Promise<boolean>}
 */
async function handleProxyButtons(interaction) {
  if (!interaction.isButton()) return false;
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

  await interaction.deferReply({ ephemeral: true });

  try {
    // 1. Kiểm tra số dư & danh sách đơn hàng Proxy5Stars
    if (customId === 'p5s_status') {
      const [balRes, list] = await Promise.all([
        proxy5stars.getBalance(),
        proxy5stars.listProxies()
      ]);

      const lines = list.slice(0, 10).map((item, idx) => {
        const raw = item.proxy_socks || item.proxy || 'N/A';
        const ipPort = raw.split(':').slice(0, 2).join(':');
        return `**#${idx + 1}** ID \`${item.idproxy}\` | Đơn \`${item.ma_don}\` | \`${ipPort}\` (${item.giao_thuc || 'N/A'}) — \`${item.trang_thai}\` (còn \`${item.con_lai_ngay}d\`)`;
      });

      const embed = new EmbedBuilder()
        .setTitle('📊 TÀI KHOẢN PROXY5STARS')
        .setColor(0x3b82f6)
        .addFields(
          { name: '💰 Số dư hiện tại', value: `**${proxy5stars.formatVnd(balRes?.so_du)}**`, inline: true },
          { name: '📦 Tổng số Proxy đang có', value: `\`${list.length}\` proxy`, inline: true },
          {
            name: '📋 Danh sách (tối đa 10 dòng đầu)',
            value: lines.length > 0 ? lines.join('\n') : '*Không có proxy nào trong tài khoản.*',
            inline: false
          }
        )
        .setTimestamp();

      await interaction.editReply({ embeds: [embed] });
      return true;
    }

    // 2. Đồng bộ toàn bộ Proxy đang chạy từ Proxy5Stars vào ProxyManager
    if (customId === 'p5s_sync') {
      const list = await proxy5stars.listProxies();
      const running = list.filter(p => !p.trang_thai || p.trang_thai === 'dang_chay');
      const proxyStrings = running
        .map(p => proxy5stars.formatProxyStringFrom5Stars(p))
        .filter(Boolean);

      if (proxyStrings.length === 0) {
        await interaction.editReply('⚠️ Không tìm thấy proxy nào đang hoạt động (`dang_chay`) trên Proxy5Stars để đồng bộ.');
        return true;
      }

      const addRes = await proxyManager.addProxies({
        proxies: proxyStrings,
        label: 'Proxy5Stars'
      });
      const syncRes = await queueDispatcher.syncAllWorkersProxy('Đồng bộ từ Proxy5Stars');

      await interaction.editReply(
        `✅ **Đã đồng bộ Proxy5Stars vào Pool thành công!**\n` +
        `• Thêm mới: **${addRes.addedCount}** | Cập nhật: **${addRes.updatedCount}**\n` +
        `• Đã đồng bộ tới **${syncRes.syncedCount}/${syncRes.total}** Worker.`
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

    // 4. Gia hạn Proxy (+1 ngày hoặc +7 ngày)
    if (customId.startsWith('p5s_renew_')) {
      const parts = customId.split('_');
      const days = parseInt(parts[2], 10) || 1;
      const targetToken = parts.slice(3).join('_');
      const { idproxy } = await resolveProxy5StarsId(targetToken);

      if (!idproxy) {
        await interaction.editReply('❌ Không xác định được `idproxy` trên Proxy5Stars để gia hạn. Hãy dùng nút **Đồng bộ Pool 5Stars** hoặc kiểm tra lệnh `!p5s list`.');
        return true;
      }

      const res = await proxy5stars.renewProxy({ idproxy, ngay: days });
      await interaction.editReply(
        `✅ **Đã gửi lệnh gia hạn Proxy ID \`${idproxy}\` thêm \`${days} ngày\`!**\n` +
        `• Phản hồi: \`${res.comen || 'Thành công'}\`\n` +
        `• Phí dự kiến: **${proxy5stars.formatVnd(res.phi_du_kien)}**`
      );
      return true;
    }

    // 5. Đổi Proxy mới (doi_proxy) và tự cập nhật vào ProxyManager
    if (customId.startsWith('p5s_change_')) {
      const targetToken = customId.replace('p5s_change_', '');
      const { idproxy, localProxy, matched } = await resolveProxy5StarsId(targetToken);

      if (!idproxy) {
        await interaction.editReply('❌ Không xác định được `idproxy` trên Proxy5Stars để đổi proxy mới.');
        return true;
      }

      const changeRes = await proxy5stars.changeProxy({
        idproxy,
        giao_thuc: matched?.giao_thuc || (localProxy?.protocol === 'http' ? 'HTTP' : 'SOCKS5')
      });

      let newProxyInfoText = '';
      if (changeRes?.ma_doi) {
        // Đợi 1.5s rồi lấy thông tin proxy mới theo ma_doi
        await new Promise(r => setTimeout(r, 1500));
        const newItems = await proxy5stars.listProxies({ ma_doi: changeRes.ma_doi }).catch(() => []);
        const newItem = newItems[0];
        const newStr = proxy5stars.formatProxyStringFrom5Stars(newItem);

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
          const syncRes = await queueDispatcher.syncAllWorkersProxy('Đổi Proxy mới từ Proxy5Stars');
          newProxyInfoText =
            `\n• Proxy mới: \`${addedProxy?.maskedUrl || newStr}\`` +
            `\n• Đã đồng bộ tới **${syncRes.syncedCount}/${syncRes.total}** Worker.`;
        }
      }

      await interaction.editReply(
        `✅ **Đã gửi lệnh đổi Proxy mới cho ID \`${idproxy}\`!**\n` +
        `• Mã đổi: \`${changeRes.ma_doi || 'N/A'}\` | Phí dự kiến: **${proxy5stars.formatVnd(changeRes.phi_du_kien)}**\n` +
        `• Ghi chú: \`${changeRes.comen || 'Thành công'}\`${newProxyInfoText}`
      );
      return true;
    }

    // 6. Xoay IP ngay (nếu proxy có key_xoay)
    if (customId.startsWith('p5s_rotateip_')) {
      const idproxy = customId.replace('p5s_rotateip_', '').trim();
      const list = await proxy5stars.listProxies({ idproxy });
      const item = list[0];
      if (!item || !item.key_xoay) {
        await interaction.editReply('⚠️ Proxy này không hỗ trợ `key_xoay` để xoay IP tức thì.');
        return true;
      }
      const rotRes = await proxy5stars.rotateKeyXoay(item.key_xoay);
      await interaction.editReply(`⚡ **Đã gửi lệnh xoay IP cho Proxy \`${idproxy}\`:**\n\`\`\`json\n${JSON.stringify(rotRes, null, 2).slice(0, 800)}\n\`\`\``);
      return true;
    }

    return false;
  } catch (err) {
    console.error('[ProxyButtonHandler] Lỗi xử lý nút:', err);
    await interaction.editReply(`❌ **Thao tác thất bại:** ${err.message}`).catch(() => {});
    return true;
  }
}

module.exports = {
  handleProxyButtons
};
