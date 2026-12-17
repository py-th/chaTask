// src/main/windows/stickyNote.js
const { BrowserWindow, screen, nativeImage, app } = require('electron');
const path = require('path');
const fs = require('fs');
const { getReminderRuleByTaskId } = require('../../database/repositories/reminderRepository');
const { updateTask, saveTimelineNote, deleteTimelineNote, hideTimelineNote, getTimelineSortOrder, getTimelineNoteBySenderName, getTasksBySenderName } = require('../../database/repositories/taskRepository');
const { loadUserSettings } = require('../configManager');
const { getDefaultSingleSkin, getDefaultTimelineSkin } = require('../services/skinService');
const { escapeHtml } = require('../../shared/utils');
const { DEFAULT_AVATAR_SVG_45, DEFAULT_AVATAR_SVG_40, PRIORITY_COLORS } = require('../../shared/constants');
const { getResourcePath } = require('../utils/resourcePath');

function getStickyIconPath() {
  return getResourcePath('resource', 'tray_icon48.png') || getResourcePath('resource', 'tray_icon32.png') || null;
}

function formatDateTime(isoString) {
  const date = new Date(isoString);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${month}/${day} ${hours}:${minutes}`;
}

function formatDateTimeWithYear(isoString) {
  const date = new Date(isoString);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${year}/${month}/${day} ${hours}:${minutes}`;
}

class StickyNoteManager {
  constructor(reminderService) {
    this.notes = new Map();
    this.nextId = 1;
    this.templatePath = path.join(__dirname, '../templates/stickyTemplate.html');
    this.scriptPath = path.join(__dirname, '../templates/stickyScript.js');
    this.timelineTemplatePath = path.join(__dirname, '../templates/stickyTimelineTemplate.html');
    this.timelineScriptPath = path.join(__dirname, '../templates/stickyTimelineScript.js');
    this.reminderService = reminderService;
    this._isQuitting = false;   // 应用退出标记，退出时不拦截 close 事件
    app.on('before-quit', () => { this._isQuitting = true; });
    this.settings = {
      edgeSnap: true,
      edgeSnapThreshold: 10,
      foldedSize: 45,
      foldedAvatarSize: 45,
      foldedEdge: 'right',
      taskTextMaxLength: 200,
      foldedDimDelay: 1,
      defaultWidth: 300,
      minHeight: 60
    };
    this.loadSettings();
    this.stickyIcon = null;
    const iconPath = getStickyIconPath();
    if (iconPath) {
      try {
        this.stickyIcon = nativeImage.createFromPath(iconPath);
      } catch (err) {
        console.error('[StickyNote] 加载便签图标失败:', err);
      }
    }
  }

  // 从用户设置加载便签相关配置
  loadSettings() {
    try {
      const userSettings = loadUserSettings();
      const stickySettings = userSettings.sticky || {};
      const generalSettings = userSettings.general || {};
      this.settings.edgeSnap = stickySettings.edgeSnap !== false;
      this.settings.edgeSnapThreshold = stickySettings.edgeSnapThreshold || 10;
      this.settings.foldedAvatarSize = this._clampFoldedAvatarSize(stickySettings.foldedAvatarSize);
      this.settings.foldedEdge = this._normalizeFoldedEdge(stickySettings.foldedEdge);
      this.settings.taskTextMaxLength = this._clampTaskTextMaxLength(stickySettings.taskTextMaxLength);
      this.settings.foldedDimDelay = this._clampFoldedDimDelay(generalSettings.foldedDimDelay);
      this.settings.skipTaskbar = stickySettings.skipTaskbar !== false;
      this.settings.defaultWidth = this._clampSingleWidth(stickySettings.defaultWidth);
      this.settings.timelineWidth = this._clampTimelineWidth(stickySettings.timelineWidth);
      this.settings.timelineHeight = this._clampTimelineHeight(stickySettings.timelineHeight);
    } catch (err) {
      console.error('[StickyNote] 加载便签设置失败:', err);
    }
  }

  _clampSingleWidth(size) {
    const n = parseInt(size, 10);
    if (isNaN(n)) return 300;
    return Math.max(200, Math.min(600, n));
  }

  _clampTimelineWidth(size) {
    const n = parseInt(size, 10);
    if (isNaN(n)) return 300;
    return Math.max(250, Math.min(800, n));
  }

  _clampTimelineHeight(size) {
    const n = parseInt(size, 10);
    if (isNaN(n)) return 400;
    return Math.max(200, Math.min(1000, n));
  }

  _clampFoldedAvatarSize(size) {
    const n = parseInt(size, 10);
    if (isNaN(n)) return 45;
    return Math.max(30, Math.min(60, n));
  }

  _normalizeFoldedEdge(edge) {
    if (edge === 'top' || edge === 'left' || edge === 'right') return edge;
    return 'right';
  }

  _clampTaskTextMaxLength(length) {
    const n = parseInt(length, 10);
    if (isNaN(n)) return 200;
    return Math.max(50, Math.min(1000, n));
  }

  _clampFoldedDimDelay(delay) {
    const n = parseInt(delay, 10);
    if (isNaN(n)) return 1;
    if (n === 1 || n === 3 || n === 5) return n;
    return 1;
  }

  // 当设置中的任务文本最大长度变化时，同步更新所有已打开便签
  updateTaskTextMaxLength(length) {
    const newLength = this._clampTaskTextMaxLength(length);
    if (this.settings.taskTextMaxLength === newLength) return;
    this.settings.taskTextMaxLength = newLength;

    for (const [id, note] of this.notes.entries()) {
      if (!note.win || note.win.isDestroyed()) continue;
      try {
        note.win.webContents.send('update-task-text-max-length', newLength);
      } catch (err) {
        console.error('同步任务文本最大长度失败:', err);
      }
    }
  }

  // 当设置中的折叠头像大小变化时，同步更新所有已打开便签
  updateFoldedAvatarSize(size) {
    const newSize = this._clampFoldedAvatarSize(size);
    if (this.settings.foldedAvatarSize === newSize) return;
    this.settings.foldedAvatarSize = newSize;

    for (const [id, note] of this.notes.entries()) {
      if (!note.win || note.win.isDestroyed()) continue;

      // 如果便签当前处于折叠状态，需要同步调整窗口尺寸和贴边位置
      if (note.isFolded) {
        const bounds = note.win.getBounds();
        const workArea = this.getCurrentDisplayWorkArea(note.win);
        let newX = bounds.x;
        let newY = bounds.y;

        if (note.snapEdge === 'right') {
          newX = workArea.x + workArea.width - newSize;
        } else if (note.snapEdge === 'left') {
          newX = workArea.x;
        } else if (note.snapEdge === 'top') {
          newY = workArea.y;
        }

        note.win.setMinimumSize(newSize, newSize);
        note.win.setBounds({ width: newSize, height: newSize, x: newX, y: newY });
      }

      note.win.webContents.send('update-folded-avatar-size', newSize);
    }
  }

  // 当设置中的默认贴边位置变化时，同步更新所有已折叠便签
  updateFoldedEdge(edge) {
    const newEdge = this._normalizeFoldedEdge(edge);
    if (this.settings.foldedEdge === newEdge) return;
    this.settings.foldedEdge = newEdge;

    for (const [id, note] of this.notes.entries()) {
      if (!note.win || note.win.isDestroyed() || !note.isFolded) continue;

      const size = this.settings.foldedAvatarSize;
      const workArea = this.getCurrentDisplayWorkArea(note.win);
      let newX = note.win.getBounds().x;
      let newY = note.win.getBounds().y;

      if (newEdge === 'right') {
        newX = workArea.x + workArea.width - size;
        newY = workArea.y;
      } else if (newEdge === 'left') {
        newX = workArea.x;
        newY = workArea.y;
      } else if (newEdge === 'top') {
        newX = workArea.x;
        newY = workArea.y;
      }

      note.snapEdge = newEdge;
      note.win.setMinimumSize(size, size);
      note.win.setBounds({ width: size, height: size, x: newX, y: newY });
    }
  }

  // 当设置中的贴边折叠延时半透明时间变化时，同步更新所有已打开便签
  updateFoldedDimDelay(delay) {
    const newDelay = this._clampFoldedDimDelay(delay);
    if (this.settings.foldedDimDelay === newDelay) return;
    this.settings.foldedDimDelay = newDelay;

    for (const [id, note] of this.notes.entries()) {
      if (!note.win || note.win.isDestroyed()) continue;
      try {
        note.win.webContents.send('update-folded-dim-delay', newDelay);
      } catch (err) {
        console.error('[StickyNote] 同步贴边折叠延时半透明时间失败:', err);
      }
    }
  }

  // 读取并填充 HTML 模板
  generateHTML(task, id) {
    try {
      let template = fs.readFileSync(this.templatePath, 'utf8');
      const scriptContent = fs.readFileSync(this.scriptPath, 'utf8');
      
      // 获取状态图标（与折叠时头像上显示的一致）
      const getStatusIcon = (status) => {
        switch (status) {
          case 'pending': return '⏰';
          case 'in_progress': return '⏳';
          case 'completed': return '✅';
          case 'overdue': return '⚠️';
          default: return '⏰';
        }
      };

      // 获取优先级图标
      const getPriorityIcon = (priority) => {
        switch (priority) {
          case 'high': return '🔴';
          case 'medium': return '🟡';
          case 'low': return '🟢';
          case 'none': return '⚪';
          default: return '⚪';
        }
      };

      // 获取状态文本（用于工具栏徽章）
      const getStatusLabel = (status) => {
        switch (status) {
          case 'pending': return '待办';
          case 'in_progress': return '进行中';
          case 'completed': return '已完成';
          case 'overdue': return '逾期';
          default: return '待办';
        }
      };

      // 获取优先级文本（用于工具栏徽章）
      const getPriorityLabel = (priority) => {
        switch (priority) {
          case 'high': return '高';
          case 'medium': return '中';
          case 'low': return '低';
          case 'none': return '无';
          default: return '无';
        }
      };

      // 获取便签背景色：用户手动设置 > 优先级默认颜色
      const priorityDefaultColor = PRIORITY_COLORS[task.priority] || PRIORITY_COLORS.none;
      const noteBackgroundColor = task.color && task.color.trim() ? task.color : priorityDefaultColor;

      // 获取状态图标
      let statusIcon = '';
      switch (task.status) {
        case 'completed': statusIcon = '✅'; break;
        case 'in_progress': statusIcon = '⏳'; break;
        case 'pending': statusIcon = '⏰'; break;
        case 'overdue': statusIcon = '⚠️'; break;
        default: statusIcon = '';
      }

      // 头像图片 - 使用实际背景色
      const avatarImg = task.sender_avatar ? 
        `<img class="avatar" src="${escapeHtml(task.sender_avatar)}" style="border: 2px solid ${noteBackgroundColor};" />` : 
        `<img class="avatar" src="${DEFAULT_AVATAR_SVG_45}" style="border: 2px solid ${noteBackgroundColor};" />`;
      
        // 截止日期文本
      const dueDateText = task.due_date ? new Date(task.due_date).toLocaleDateString() : '未设置';
      const content = escapeHtml(task.content);
      const metaSenderName = escapeHtml(task.sender_name || '未知');
      const createdTime = task.created_at ? formatDateTime(task.created_at) : '';
      const source = escapeHtml(task.source || '未知');
      const sourceTimeHtml = task.source_time ? formatDateTimeWithYear(task.source_time) : '';
      const statusText = getStatusLabel(task.status);
      const priorityText = getPriorityLabel(task.priority);

      // 样式配置：以默认皮肤为基础，合并任务自定义配置
      const savedStyleConfig = task.style_config ? (typeof task.style_config === 'string' ? JSON.parse(task.style_config) : task.style_config) : {};
      const defaultSkin = getDefaultSingleSkin();
      const styleConfig = Object.assign({}, defaultSkin.style, savedStyleConfig);
      const styleConfigJson = JSON.stringify({
        opacity: task.opacity != null ? task.opacity : styleConfig.opacity,
        bgColor: styleConfig.bgColor || '',
        textColor: styleConfig.textColor || '',
        bold: styleConfig.bold || false,
        fontSize: styleConfig.fontSize || 14,
        fontFamily: styleConfig.fontFamily || '',
        lineHeight: styleConfig.lineHeight || 1.4,
        textAlign: styleConfig.textAlign || 'left',
        padding: styleConfig.padding || '',
        borderRadius: styleConfig.borderRadius || ''
      });

      // 替换模板中的占位符
      const replacements = {
        '{{noteId}}': id,
        '{{taskId}}': task.id,
        '{{priorityColor}}': noteBackgroundColor,
        '{{statusIcon}}': statusIcon,
        '{{avatarImg}}': avatarImg,
        '{{content}}': content,
        '{{metaSenderName}}': metaSenderName,
        '{{createdTime}}': createdTime,
        '{{source}}': source,
        '{{sourceTimeHtml}}': sourceTimeHtml,
        '{{dueDate}}': task.due_date || '',
        '{{dueDateText}}': dueDateText,
        '{{statusText}}': statusText,
        '{{priorityText}}': priorityText,
        '{{priority}}': task.priority || 'none',
        '{{status}}': task.status || 'pending',
        '{{opacity}}': task.opacity != null ? task.opacity : 1.0,
        '{{styleConfigJson}}': styleConfigJson,
        '{{foldedAvatarSize}}': this.settings.foldedAvatarSize,
        '{{taskTextMaxLength}}': this.settings.taskTextMaxLength,
        '{{foldedDimDelay}}': this.settings.foldedDimDelay
      };

      // 执行替换
      for (const [placeholder, value] of Object.entries(replacements)) {
        template = template.replace(new RegExp(placeholder, 'g'), value);
      }

      // 将外部脚本引用替换为内联脚本
      template = template.replace('<script src="stickyScript.js"></script>', `<script>${scriptContent}</script>`);

      return template;
    } catch (error) {
      console.error('生成便签 HTML 失败:', error);
      // 返回一个简单的错误页面
      return `<html><body><div>加载便签失败🤔</div></body></html>`;
    }
  }

  // 生成时间轴 HTML
  // sortOrder/styleConfig 可直接传入；若未传入则从 notes 缓存中读取（兼容旧调用）
  generateTimelineHTML(tasks, senderName, senderAvatar, id, sortOrder, styleConfig) {
    try {
      let template = fs.readFileSync(this.timelineTemplatePath, 'utf8');
      const scriptContent = fs.readFileSync(this.timelineScriptPath, 'utf8');
      const note = this.notes.get(id);
      const savedTimelineStyleConfig = styleConfig !== undefined
        ? styleConfig
        : (note && note.styleConfig ? note.styleConfig : {});
      const defaultTimelineSkin = getDefaultTimelineSkin();
      const timelineStyleConfig = Object.assign({}, defaultTimelineSkin.style, savedTimelineStyleConfig);
      const finalSortOrder = sortOrder !== undefined
        ? sortOrder
        : (note && note.sortOrder ? note.sortOrder : 'asc');

      // 根据排序方式处理任务列表
      let sortedTasks = [...tasks];
      if (finalSortOrder === 'desc') {
        sortedTasks.sort((a, b) => {
          const dateA = a.created_at ? new Date(a.created_at).getTime() : 0;
          const dateB = b.created_at ? new Date(b.created_at).getTime() : 0;
          return dateB - dateA; // 降序：最新在前
        });
      } else if (finalSortOrder === 'custom') {
        // 自定义排序：保持数据库中的 sort_order 顺序（已在查询时排序）
        sortedTasks.sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
      } else {
        sortedTasks.sort((a, b) => {
          const dateA = a.created_at ? new Date(a.created_at).getTime() : 0;
          const dateB = b.created_at ? new Date(b.created_at).getTime() : 0;
          return dateA - dateB; // 升序：最旧在前
        });
      }

      const getStatusText = (status) => {
        switch (status) {
          case 'pending': return '待办';
          case 'in_progress': return '进行中';
          case 'completed': return '已完成';
          case 'overdue': return '逾期';
          default: return '待办';
        }
      };

      const getPriorityText = (priority) => {
        switch (priority) {
          case 'high': return '高';
          case 'medium': return '中';
          case 'low': return '低';
          default: return '无';
        }
      };

      // 头像
      const avatarImg = senderAvatar
        ? `<img class="avatar" src="${escapeHtml(senderAvatar)}" />`
        : `<img class="avatar" src="${DEFAULT_AVATAR_SVG_40}" />`;

      // 构建任务列表 HTML
      let timelineItemsHtml = '';
      if (sortedTasks.length > 0) {
        timelineItemsHtml = '<div class="timeline-track"><div class="timeline-line"></div>';
        for (const task of sortedTasks) {
          const timeStr = task.created_at ? new Date(task.created_at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
          const isCompleted = task.status === 'completed' || task.is_completed === 1;
          const isOverdue = task.status === 'overdue';
          const completedClass = isCompleted ? ' completed' : (isOverdue ? ' overdue' : '');
          const reminderText = task.reminderRule && this.reminderService
            ? this.reminderService.getNextReminderText(task.reminderRule)
            : '';
          const dueDate = task.due_date || '';
          const dueDateText = dueDate ? new Date(dueDate + 'T00:00:00').toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) : '';
          const dueBadgeClass = dueDate ? 'due-date-badge' : 'due-date-badge empty';
          const dueBadgeText = dueDate ? `📅 ${dueDateText}` : '📅';
          const dueBadgeTitle = dueDate ? `截止: ${new Date(dueDate + 'T00:00:00').toLocaleDateString('zh-CN')}` : '设置截止日期';
          const dueDateClass = dueDate ? ' has-due-date' : '';
          timelineItemsHtml += `
          <div class="timeline-item${completedClass}" data-task-id="${escapeHtml(task.id)}">
            <div class="timeline-dot${dueDateClass}${isOverdue ? ' is-overdue' : ''}" title="点击设置任务状态" data-due-date="${escapeHtml(dueDate)}"></div>
            <div class="task-time">
              <span class="time-text">${timeStr}</span>
              <div class="drag-handle"><div class="grip-dots"><span></span><span></span><span></span><span></span><span></span><span></span></div></div>
            </div>
            <div class="task-card">
              <div class="task-text" contenteditable="false" title="双击进入编辑模式">${escapeHtml(task.content)}<span class="expand-link">展开</span></div>
              <div class="task-meta">
                <span class="meta-badge priority-${task.priority}" data-type="priority">${getPriorityText(task.priority)}</span>
                <span class="meta-badge status-${task.status}" data-type="status">${getStatusText(task.status)}</span>
                <span class="${dueBadgeClass}" title="${dueBadgeTitle}">${dueBadgeText}</span>
                ${reminderText ? `<span class="meta-badge reminder" data-task-id="${escapeHtml(task.id)}">⏰ ${reminderText}</span>` : ''}
              </div>
            </div>
          </div>`;
        }
        timelineItemsHtml += '</div>';
      } else {
        timelineItemsHtml = '<div class="timeline-empty">暂无任务</div>';
      }

      const displayName = escapeHtml(senderName || '未知');
      const senderNameJs = (senderName || '未知').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '\\"');
      const source = escapeHtml((sortedTasks.length > 0 && sortedTasks[0].source) ? sortedTasks[0].source : '未知');

      const tasksJson = JSON.stringify(sortedTasks.map(t => ({
        id: t.id,
        content: t.content,
        status: t.status,
        priority: t.priority,
        created_at: t.created_at,
        due_date: t.due_date || null,
        sort_order: t.sort_order || 0,
        reminderTime: t.reminderRule ? t.reminderRule.reminder_time : null
      })));

      const replacements = {
        '{{noteId}}': id,
        '{{senderName}}': displayName,
        '{{senderNameJs}}': senderNameJs,
        '{{taskCount}}': sortedTasks.length,
        '{{source}}': source,
        '{{avatarImg}}': avatarImg,
        '{{timelineItems}}': timelineItemsHtml,
        '{{tasksJson}}': tasksJson,
        '{{timelineStyleConfig}}': JSON.stringify(timelineStyleConfig),
        '{{foldedAvatarSize}}': this.settings.foldedAvatarSize,
        '{{taskTextMaxLength}}': this.settings.taskTextMaxLength,
        '{{foldedDimDelay}}': this.settings.foldedDimDelay
      };

      for (const [placeholder, value] of Object.entries(replacements)) {
        template = template.replace(new RegExp(placeholder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), String(value));
      }

      template = template.replace('<script src="stickyTimelineScript.js"></script>', `<script>${scriptContent}</script>`);

      return template;
    } catch (error) {
      console.error('生成时间轴便签 HTML 失败:', error);
      return `<html><body><div>加载时间轴失败🤔</div></body></html>`;
    }
  }

  // 根据联系人名称查找已打开的时间轴便签
  findTimelineNoteBySenderName(senderName) {
    for (const [id, note] of this.notes.entries()) {
      if (note.isTimeline && note.senderName === senderName && note.win && !note.win.isDestroyed()) {
        return { id, note };
      }
    }
    return null;
  }

  // 打开时间轴便签（若已打开则聚焦，否则从数据库恢复或新建）
  openTimelineNote(senderName) {
    const existing = this.findTimelineNoteBySenderName(senderName);
    if (existing) {
      if (!existing.note.win.isDestroyed()) {
        existing.note.win.focus();
      }
      return existing.id;
    }

    const record = getTimelineNoteBySenderName(senderName);
    if (!record) return null;

    const tasks = getTasksBySenderName(senderName);
    let styleConfig = {};
    try {
      styleConfig = record.style_config ? (typeof record.style_config === 'string' ? JSON.parse(record.style_config) : record.style_config) : {};
    } catch (err) {
      console.error('[StickyNote] 解析时间轴样式配置失败:', err);
    }

    const options = {
      position: { x: record.position_x, y: record.position_y },
      isPinned: record.is_pinned === 1,
      styleConfig,
      sortOrder: record.sort_order || 'asc'
    };
    return this.createTimelineNote(tasks, senderName, record.sender_avatar, options);
  }

  // 关闭时间轴便签并保存状态
  closeTimelineNote(senderName) {
    const existing = this.findTimelineNoteBySenderName(senderName);
    if (!existing) return false;

    const { id, note } = existing;
    try {
      if (!note.win.isDestroyed()) {
        const [x, y] = note.win.getPosition();
        saveTimelineNote(note.senderName, note.senderAvatar, note.styleConfig,
          note.win.isAlwaysOnTop(), x, y, note.sortOrder || 'asc');
      }
    } catch (err) {
      console.error('[StickyNote] 关闭时间轴便签前保存状态失败:', err);
    }

    note._closing = true;
    if (!note.win.isDestroyed()) {
      note.win.close();
    }
    this.notes.delete(id);
    return true;
  }

  createTimelineNote(tasks, senderName, senderAvatar, options = {}) {
    const id = this.nextId++;
    this.loadSettings();
    const userSettings = loadUserSettings();
    const skipTaskbar = userSettings.sticky && userSettings.sticky.skipTaskbar !== false;

    let taskbarIcon = this.stickyIcon;
    if (senderAvatar && !senderAvatar.includes('svg+xml')) {
      try {
        if (senderAvatar.startsWith('data:image/')) {
          taskbarIcon = nativeImage.createFromDataURL(senderAvatar);
        } else {
          const base64Data = senderAvatar.replace(/^data:image\/\w+;base64,/, '');
          const buffer = Buffer.from(base64Data, 'base64');
          taskbarIcon = nativeImage.createFromBuffer(buffer);
        }
      } catch (err) {
        console.error('[StickyNote] 从头像创建时间轴图标失败:', err);
        taskbarIcon = this.stickyIcon;
      }
    }
    const timelineWidth = this.settings.timelineWidth;
    const timelineHeight = this.settings.timelineHeight;
    // 创建时间轴便签窗口
    const winOptions = {
      width: timelineWidth,
      height: timelineHeight,
      show: false,
      alwaysOnTop: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: true,
      skipTaskbar: skipTaskbar,
      icon: taskbarIcon || undefined,
      minWidth: timelineWidth,
      minHeight: timelineHeight,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        preload: path.join(__dirname, '../../preload/index.js')
      }
    };

    // 恢复位置和置顶状态（位置需收敛到当前屏幕，避免缩放/分辨率变化后便签落在屏幕外）
    if (options.position && options.position.x != null && options.position.y != null) {
      const restoredPosition = this.clampPositionToDisplay(
        options.position.x, options.position.y, timelineWidth, timelineHeight
      );
      winOptions.x = restoredPosition.x;
      winOptions.y = restoredPosition.y;
    }
    if (options.isPinned) {
      winOptions.alwaysOnTop = true;
    }

    const win = new BrowserWindow(winOptions);
    win.setHasShadow(false);
    const initialStyleConfig = options.styleConfig || { opacity: 1, bgColor: '' };
    const initialSortOrder = options.sortOrder || getTimelineSortOrder(senderName) || 'asc';

    // 必须先在 notes 中注册，generateTimelineHTML 才能读取到 sortOrder/styleConfig
    this.notes.set(id, {
      win,
      taskId: null,
      isTimeline: true,
      senderName: senderName,
      senderAvatar: senderAvatar,
      isFolded: false,
      originalBounds: null,
      snapEdge: null,
      isDragging: false,
      styleConfig: initialStyleConfig,
      sortOrder: initialSortOrder,
      _closing: false
    });

    const html = this.generateTimelineHTML(tasks, senderName, senderAvatar, id, initialSortOrder, initialStyleConfig);
    win.loadURL(`data:text/html,${encodeURIComponent(html)}`);

    // 保存位置和状态的辅助函数
    const saveTimelineState = () => {
      try {
        const n = this.notes.get(id);
        if (n && n.isTimeline && !win.isDestroyed() && !n._closing) {
          const [x, y] = win.getPosition();
          saveTimelineNote(n.senderName, n.senderAvatar, n.styleConfig,
            win.isAlwaysOnTop(), x, y, n.sortOrder || 'asc');
        }
      } catch (err) {
        console.error('[StickyNote] 保存时间轴便签状态失败:', err);
      }
    };

    // 关闭时：保存状态 → 清理注册 → 窗口归还对象池（应用退出时不拦截）
    win.on('close', (e) => {
      if (this._isQuitting) return; // 应用退出，让窗口正常关闭
      e.preventDefault();
      const n = this.notes.get(id);
      if (!n) return;
      // 非 deleteNote 触发的关闭（如直接点击关闭），需要保存状态
      if (n.isTimeline && !n._closing) {
        try {
          const [x, y] = win.getPosition();
          saveTimelineNote(n.senderName, n.senderAvatar, n.styleConfig,
            win.isAlwaysOnTop(), x, y, n.sortOrder || 'asc');
        } catch (err) {
          console.error('[StickyNote] 保存时间轴便签状态失败:', err);
        }
      }
      this.notes.delete(id);
      win.destroy();
    });

    // 监听位置变化，实时保存
    win.on('moved', saveTimelineState);

    // 页面加载完成后，应用恢复样式
    win.webContents.on('did-finish-load', () => {
      // 应用恢复样式
      if (initialStyleConfig && (initialStyleConfig.opacity !== 1 || initialStyleConfig.bgColor)) {
        win.webContents.send('timeline-update-opacity', initialStyleConfig.opacity);
        if (initialStyleConfig.bgColor) {
          win.webContents.send('timeline-update-bgcolor', initialStyleConfig.bgColor);
        }
      }
      // 应用排序方式（custom 模式下 HTML 生成时已按 sort_order 排好序，无需前端再排序）
      if (initialSortOrder !== 'asc' && initialSortOrder !== 'custom') {
        win.webContents.send('timeline-sort-tasks', initialSortOrder);
      }
      win.show();
    });

    // 创建时保存到数据库
    try {
      const [x, y] = win.getPosition();
      saveTimelineNote(senderName, senderAvatar, initialStyleConfig,
        win.isAlwaysOnTop(), x, y, initialSortOrder);
    } catch (err) {
      console.error('[StickyNote] 保存时间轴便签到数据库失败:', err);
    }

    return id;
  }

  async createNote(task) {
    const id = this.nextId++;
    this.loadSettings();
    // 读取用户设置中的 skipTaskbar 配置
    const userSettings = loadUserSettings();
    const skipTaskbar = userSettings.sticky && userSettings.sticky.skipTaskbar !== false;

    // 优先使用任务头像作为任务栏图标（跳过 SVG 格式的默认头像）
    let taskbarIcon = this.stickyIcon;
    if (task.sender_avatar && !task.sender_avatar.includes('svg+xml')) {
      try {
        if (task.sender_avatar.startsWith('data:image/')) {
          taskbarIcon = nativeImage.createFromDataURL(task.sender_avatar);
        } else {
          const base64Data = task.sender_avatar.replace(/^data:image\/\w+;base64,/, '');
          const buffer = Buffer.from(base64Data, 'base64');
          taskbarIcon = nativeImage.createFromBuffer(buffer);
        }
      } catch (err) {
        console.error('[StickyNote] 从头像创建图标失败:', err);
        taskbarIcon = this.stickyIcon;
      }
    }
    // 创建便签窗口
    const noteWidth = this.settings.defaultWidth || 300;
    const noteHeight = this.settings.minHeight || 60;
    // 恢复位置时收敛到当前屏幕，避免缩放/分辨率变化后便签落在屏幕外
    const restoredPosition = this.clampPositionToDisplay(task.position_x, task.position_y, noteWidth, noteHeight);
    const win = new BrowserWindow({
      width: noteWidth,
      height: noteHeight,
      show: false,
      x: restoredPosition ? restoredPosition.x : undefined,
      y: restoredPosition ? restoredPosition.y : undefined,
      alwaysOnTop: task.is_pinned === 1,
      frame: false,
      transparent: true,
      resizable: false,
      movable: true,
      skipTaskbar: skipTaskbar,
      icon: taskbarIcon || undefined,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        preload: path.join(__dirname, '../../preload/index.js')
      }
    });
    win.setHasShadow(false);

    const html = this.generateHTML(task, id);
    win.loadURL(`data:text/html,${encodeURIComponent(html)}`);

    win.webContents.on('did-finish-load', async () => {
      win.webContents.executeJavaScript(`
        const body = document.body;
        const resizeObserver = new ResizeObserver(() => {
          const height = body.scrollHeight;
          window.electronAPI.send('resize-sticky', { id: ${id}, height });
        });
        resizeObserver.observe(body);
      `);

      // 加载提醒信息显示
      console.log(`[StickyNote] did-finish-load, taskId=${task.id}, reminderService=${!!this.reminderService}`);
      if (this.reminderService) {
        try {
          const rule = getReminderRuleByTaskId(task.id);
          console.log(`[StickyNote] 查询提醒规则: taskId=${task.id}, rule=${!!rule}`);
          if (rule) {
            console.log(`[StickyNote] 规则详情: repeat_type=${rule.repeat_type}, reminder_time=${rule.reminder_time}, start_date=${rule.start_date}, end_date=${rule.end_date}`);
            const nextText = this.reminderService.getNextReminderText(rule);
            console.log(`[StickyNote] 下次提醒文本: ${nextText}`);
            if (nextText) {
              win.webContents.send('update-reminder-info', nextText);
            }
          }
        } catch (err) {
          console.error('[StickyNote] 加载提醒信息失败:', err);
        }
      } else {
        console.log('[StickyNote] reminderService 未设置，跳过提醒信息加载');
      }
      win.show();
    });

    win.on('close', (e) => {
      if (this._isQuitting) return; // 应用退出，让窗口正常关闭
      e.preventDefault();
      this.notes.delete(id);
      win.destroy();
    });

    this.notes.set(id, { 
      win, 
      taskId: task.id, 
      isFolded: false, 
      originalBounds: null,
      snapEdge: null,
      isDragging: false
    });
    return id;
  }

  resizeNote(id, height) {
    const note = this.notes.get(id);
    if (note && !note.win.isDestroyed()) {
      // 折叠状态下不调整窗口大小，避免将 45x45 的折叠窗口撑高到 60px 导致底部出现透明区域
      if (note.isFolded) return;
      const minHeight = this.settings.minHeight || 60;
      const newHeight = Math.max(minHeight, height);
      note.win.setBounds({ height: newHeight });
    }
  }

  getCurrentDisplayWorkArea(win) {
    const bounds = win.getBounds();
    const displays = screen.getAllDisplays();
    const centerX = bounds.x + bounds.width / 2;
    const centerY = bounds.y + bounds.height / 2;
    const display = displays.find(d => 
      centerX >= d.bounds.x && centerX <= d.bounds.x + d.bounds.width &&
      centerY >= d.bounds.y && centerY <= d.bounds.y + d.bounds.height
    ) || screen.getPrimaryDisplay();
    return display.workArea;
  }

  /**
   * 将保存的便签坐标收敛到当前显示器工作区内。
   * 用户修改缩放比例/分辨率或拔掉副屏后，旧坐标可能落在屏幕外（表现为便签“消失”），
   * 这里按与目标矩形重叠面积最大的显示器回收，完全不相交时回落到主显示器。
   */
  clampPositionToDisplay(x, y, width, height) {
    if (x == null || y == null) return null;
    const displays = screen.getAllDisplays();
    if (displays.length === 0) return null;

    const w = Math.max(1, Math.round(width || this.settings.defaultWidth || 300));
    const h = Math.max(1, Math.round(height || this.settings.minHeight || 60));
    const targetX = Math.round(x);
    const targetY = Math.round(y);

    let workArea = null;
    let bestArea = 0;
    for (const d of displays) {
      const wa = d.workArea;
      const overlapW = Math.min(targetX + w, wa.x + wa.width) - Math.max(targetX, wa.x);
      const overlapH = Math.min(targetY + h, wa.y + wa.height) - Math.max(targetY, wa.y);
      const area = Math.max(0, overlapW) * Math.max(0, overlapH);
      if (area > bestArea) {
        bestArea = area;
        workArea = wa;
      }
    }
    if (!workArea) workArea = screen.getPrimaryDisplay().workArea;

    const maxX = workArea.x + Math.max(0, workArea.width - w);
    const maxY = workArea.y + Math.max(0, workArea.height - h);
    return {
      x: Math.min(Math.max(workArea.x, targetX), maxX),
      y: Math.min(Math.max(workArea.y, targetY), maxY)
    };
  }

  /**
   * 移动便签窗口并保持尺寸不变。
   * Windows 在非 100% 缩放（125%/150%）下会把 DIP 换算成物理像素并向上取整，
   * 只用 setPosition 连续移动会让取整误差累加到窗口尺寸上（便签越拖越宽），
   * 因此这里显式带上当前宽高。
   */
  moveWindow(win, x, y) {
    if (!win || win.isDestroyed()) return;
    const bounds = win.getBounds();
    win.setBounds({
      x: Math.round(x),
      y: Math.round(y),
      width: bounds.width,
      height: bounds.height
    });
  }

  startDrag(id, mouseX, mouseY) {
    const note = this.notes.get(id);
    if (note) {
      note.isDragging = true;
      if (note.isFolded) {
        this.unfoldNote(note.win, id);
        // 从折叠状态拖拽展开时，将窗口移动到鼠标附近，避免跳回 originalBounds 导致远离鼠标
        if (mouseX != null && mouseY != null) {
          const bounds = note.win.getBounds();
          const newX = Math.round(mouseX - bounds.width / 2);
          const newY = Math.round(mouseY - 30);
          this.moveWindow(note.win, newX, newY);
        }
      }
    }
  }

  endDrag(id) {
    const note = this.notes.get(id);
    if (note) {
      note.isDragging = false;
      // 保存位置到数据库
      this.saveNotePosition(note);
      setTimeout(() => {
        this.checkEdgeSnap(note.win, id);
      }, 100);
    }
  }

  // 保存便签位置到数据库
  saveNotePosition(note) {
    if (!note || !note.win || note.win.isDestroyed()) return;
    const [x, y] = note.win.getPosition();
    try {
      updateTask(note.taskId, { position_x: x, position_y: y });
    } catch (err) {
      console.error('[StickyNote] 保存位置失败:', err);
    }
  }

  checkEdgeSnap(win, id) {
    if (!this.settings.edgeSnap) return;
    const note = this.notes.get(id);
    if (!note || note.isDragging) return;
    const bounds = win.getBounds();
    const workArea = this.getCurrentDisplayWorkArea(win);
    const threshold = this.settings.edgeSnapThreshold || 10;

    let snapEdge = null;
    let newX = bounds.x;
    let newY = bounds.y;
    // 使用工作区左上角原点，兼容多显示器（工作区 x/y 可能不为 0）与任务栏在左/上的情况
    const workLeft = workArea.x;
    const workTop = workArea.y;
    const workRight = workArea.x + workArea.width;

    // 检测顶部贴边（松开鼠标后检测）
    if (bounds.y <= workTop + threshold) {
      newY = workTop;
      snapEdge = 'top';
    }
    // 检测左侧贴边（松开鼠标后检测）
    else if (bounds.x <= workLeft + threshold) {
      newX = workLeft;
      snapEdge = 'left';
    }
    // 检测右侧贴边（松开鼠标后检测）
    else {
      const rightEdge = bounds.x + bounds.width;
      const isNearEdge = rightEdge >= workRight - threshold;
      const isOutside = rightEdge > workRight;
      
      if (isNearEdge || isOutside) {
        snapEdge = 'right';
        newX = workRight - bounds.width;
      }
    }

    if (snapEdge && !note.isFolded) {
      if (newX !== bounds.x || newY !== bounds.y) {
        this.moveWindow(win, newX, newY);
      }
      this.foldNote(win, id, snapEdge);
    } 
    else if (!snapEdge && note.isFolded) {
      this.unfoldNote(win, id);
    }
  }

  // 折叠便签，增加 edge 参数（'left'/'right'/'top'）
  foldNote(win, id, edge) {
    const note = this.notes.get(id);
    if (!note || note.isFolded) return;

    // 保存原始位置和尺寸
    const currentBounds = win.getBounds();
    note.originalBounds = {
      x: currentBounds.x,
      y: currentBounds.y,
      width: currentBounds.width,
      height: currentBounds.height
    };

    // 时间轴便签使用与单个便签相同的折叠尺寸，但通过圆角正方形头像区分
    const foldedSize = this.settings.foldedAvatarSize || 45;
    let newX = currentBounds.x;
    let newY = currentBounds.y;

    // 根据贴边方向调整折叠后的位置，使折叠窗口仍贴边（基于工作区原点，兼容任务栏/多显示器）
    const snapWorkArea = this.getCurrentDisplayWorkArea(win);
    if (edge === 'right') {
      newX = snapWorkArea.x + snapWorkArea.width - foldedSize;
    } else if (edge === 'left') {
      newX = snapWorkArea.x;
    } else if (edge === 'top') {
      newY = snapWorkArea.y;
    }

    // 先解除最小尺寸限制，确保折叠窗口能真正变为 45x45
    win.setMinimumSize(foldedSize, foldedSize);
    // 设置折叠后的尺寸和位置
    win.setBounds({ width: foldedSize, height: foldedSize, x: newX, y: newY });
    // 通知前端进入折叠模式（时间轴使用不同的事件名）
    if (note.isTimeline) {
      win.webContents.send('fold-timeline-note');
    } else {
      win.webContents.send('fold-note');
    }
    note.isFolded = true;
    note.snapEdge = edge; // 记录贴边方向，供展开时使用（可选）
  }

  // 展开便签，恢复原始位置和尺寸
  unfoldNote(win, id) {
    const note = this.notes.get(id);
    if (!note || !note.isFolded || !note.originalBounds) return;

    // 第一步：先恢复最小尺寸限制，再恢复窗口尺寸，避免 setBounds 被最小高度限制
    const minWidth = this.settings.minWidth || 300;
    const minHeight = note.isTimeline ? 200 : (this.settings.minHeight || 60);
    win.setMinimumSize(minWidth, minHeight);
    // 立即恢复窗口到原始尺寸和位置（此时前端仍处于折叠模式，内容隐藏）
    win.setBounds({
        x: note.originalBounds.x,
        y: note.originalBounds.y,
        width: note.originalBounds.width,
        height: note.originalBounds.height
    });

    // 第二步：通知前端移除 folded-mode，显示内容（时间轴使用不同的事件名）
    if (note.isTimeline) {
      win.webContents.send('unfold-timeline-note');
    } else {
      win.webContents.send('unfold-note');
    }

    note.isFolded = false;
    note.snapEdge = null;
}

  // 删除便签
  deleteNote(id) {
    const note = this.notes.get(id);
    if (note && note.isTimeline) {
      try {
        note._closing = true;
        hideTimelineNote(note.senderName);
      } catch (err) {
        console.error('[StickyNote] 隐藏时间轴便签失败:', err);
      }
    }
    if (note && note.win && !note.win.isDestroyed()) {
      note.win.close(); // close 事件中处理 notes.delete + 窗口归还对象池
    } else {
      this.notes.delete(id); // 窗口已销毁，直接清理注册
    }
  }
}

module.exports = StickyNoteManager;