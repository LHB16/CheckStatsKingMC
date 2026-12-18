/**
 * commands/amethyst.js - Slash Command /amethyst & Prefix ?amethyst
 * @description Tra cứu công cụ ᴀᴍᴇᴛʜʏsᴛ đang rao bán trên Chợ Đấu Giá (AH) KingMC (5 item/trang).
 */

const { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, AttachmentBuilder } = require('discord.js');
const { getCustomEmoji } = require('../helpers/utils');
const { recordError } = require('../helpers/reportHelper');
const configHelper = require('../helpers/configHelper');
const { renderBatchTablePages } = require('../helpers/renderHelper');
const { chunkArray, buildPaginationRow, createPaginationSession, formatAhTextPage } = require('../helpers/paginationHelper');

const AMETHYST_QUERY = 'ᴀᴍᴇᴛʜʏsᴛ';
const AMETHYST_PAGE_SIZE = 5;

module.exports = {
  data: new SlashCommandBuilder()
    .setName('amethyst')
    .setDescription('Kiểm tra giá công cụ ᴀᴍᴇᴛʜʏsᴛ trên Chợ Đấu Giá (AH) KingMC'),

  async execute(interaction, queueDispatcher) {
    const BOT_CHECK_TIMEOUT = parseInt(process.env.BOT_CHECK_TIMEOUT) || 15000;

    await interaction.deferReply();

    try {
      // Gửi tác vụ tìm /ah ᴀᴍᴇᴛʜʏsᴛ vào Queue Dispatcher
      const result = await queueDispatcher.enqueueTask('ah', AMETHYST_QUERY, BOT_CHECK_TIMEOUT);
      const items = result.items || [];
      const amethystEmoji = getCustomEmoji('amethyst');

      // Trường hợp KHÔNG có công cụ Amethyst nào trên AH
      if (items.length === 0) {
        const barrierEmoji = getCustomEmoji('barrier');
        const emptyEmbed = new EmbedBuilder()
          .setTitle(`${amethystEmoji} Đấu Giá (AH): **${AMETHYST_QUERY}**`)
          .setDescription(`${barrierEmoji} Không tìm thấy công cụ **${AMETHYST_QUERY}** nào trên AH.`)
          .setColor('#ef4444')
          .setFooter({ text: 'CheckStatsKingMC • Thiết kế bởi BinhLH' })
          .setTimestamp();

        return await interaction.editReply({ embeds: [emptyEmbed] });
      }

      // Chia nhỏ danh sách thành các trang 5 món (vì công cụ Amethyst hiển thị thêm 1 dòng công dụng & hạn sử dụng)
      const pages = chunkArray(items, AMETHYST_PAGE_SIZE);
      const totalPages = pages.length;
      const page1Items = pages[0];

      // Lấy chế độ hiển thị từ configHelper ('text' hoặc 'image')
      const displayMode = configHelper.getDisplayMode();

      // CHẾ ĐỘ RENDER ẢNH (Image Mode)
      if (displayMode === 'image') {
        let imageBuffers = null;
        let lastError = null;

        for (let attempt = 1; attempt <= 2; attempt++) {
          try {
            imageBuffers = await renderBatchTablePages(
              'DANH SÁCH AH',
              AMETHYST_QUERY,
              pages,
              'ah',
              AMETHYST_PAGE_SIZE
            );
            if (imageBuffers && imageBuffers.length > 0) break;
          } catch (renderErr) {
            lastError = renderErr;
            console.error(`[Discord-Bot] Lần thử ${attempt} batch render ảnh Amethyst AH lỗi:`, renderErr.message);
          }
        }

        if (imageBuffers && imageBuffers.length > 0) {
          const page1Buffer = imageBuffers[0];
          const attachment = new AttachmentBuilder(page1Buffer, { name: 'amethyst_table_p1.png' });

          const embed = new EmbedBuilder()
            .setImage('attachment://amethyst_table_p1.png')
            .setColor('#2b2d31')
            .setFooter({ text: 'CheckStatsKingMC • Thiết kế bởi BinhLH' })
            .setTimestamp();

          if (totalPages > 1) {
            const sessionId = createPaginationSession({
              interaction,
              type: 'ah',
              itemQuery: AMETHYST_QUERY,
              pages,
              pageSize: AMETHYST_PAGE_SIZE,
              titleEmoji: amethystEmoji,
              displayMode: 'image',
              initialImageBuffers: imageBuffers
            });

            const row = buildPaginationRow(sessionId, 1, totalPages);
            return await interaction.editReply({ embeds: [embed], files: [attachment], components: [row] });
          }

          return await interaction.editReply({ embeds: [embed], files: [attachment] });
        }
        console.error('[Discord-Bot] Render ảnh Amethyst AH thất bại sau 2 lần thử:', lastError?.message);
      }

      // CHẾ ĐỘ VĂN BẢN (Text Mode)
      const textTitle = totalPages > 1
        ? `${amethystEmoji} Danh sách AH: **${AMETHYST_QUERY}** (Trang 1/${totalPages})`
        : `${amethystEmoji} Danh sách AH: **${AMETHYST_QUERY}**`;

      const embed = new EmbedBuilder()
        .setTitle(textTitle)
        .setColor('#2b2d31')
        .setFooter({ text: 'CheckStatsKingMC • Thiết kế bởi BinhLH' })
        .setTimestamp();

      const descriptionText = formatAhTextPage(page1Items, AMETHYST_QUERY, 1, AMETHYST_PAGE_SIZE);
      embed.setDescription(descriptionText);

      if (totalPages > 1) {
        const sessionId = createPaginationSession({
          interaction,
          type: 'ah',
          itemQuery: AMETHYST_QUERY,
          pages,
          pageSize: AMETHYST_PAGE_SIZE,
          titleEmoji: amethystEmoji,
          displayMode: 'text'
        });

        const row = buildPaginationRow(sessionId, 1, totalPages);
        return await interaction.editReply({ embeds: [embed], components: [row] });
      }

      await interaction.editReply({ embeds: [embed] });

    } catch (error) {
      console.error(`[Discord-Bot] Lỗi khi xử lý lệnh amethyst:`, error.message);
      interaction._commandFailed = true;
      interaction._commandError = error?.message || 'Timeout / Lỗi hệ thống';
      recordError('amethyst', AMETHYST_QUERY, error);

      const barrierEmoji = getCustomEmoji('barrier');
      const errorEmbed = new EmbedBuilder()
        .setTitle(`${barrierEmoji} Lỗi kiểm tra AH Amethyst`)
        .setDescription(`Không thể lấy danh sách công cụ **${AMETHYST_QUERY}** trên AH.\n\n${barrierEmoji} Đã có lỗi xảy ra trong quá trình xử lý yêu cầu. Vui lòng thử lại sau hoặc bấm nút **Báo lỗi** bên dưới để gửi thông báo tới Admin!`)
        .setColor('#ef4444')
        .setFooter({ text: 'CheckStatsKingMC • Thiết kế bởi BinhLH' })
        .setTimestamp();

      const row = new ActionRowBuilder()
        .addComponents(
          new ButtonBuilder()
            .setCustomId(`report_error_amethyst_${AMETHYST_QUERY}`)
            .setLabel('Báo lỗi')
            .setStyle(ButtonStyle.Danger)
        );

      await interaction.editReply({ embeds: [errorEmbed], components: [row] });
    }
  }
};
