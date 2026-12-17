// src/main/utils/screenshotService.js
const { desktopCapturer, screen, BrowserWindow, app } = require('electron');
const sharp = require('sharp');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, exec } = require('child_process');
const { getResourcePath } = require('../utils/resourcePath');

// 定义覆盖层 HTML 的路径
const OVERLAY_HTML_PATH = path.join(__dirname, '../templates/screenshot-overlay.html');

class ScreenshotUtils {
    constructor() {
        this.overlay = null;
        this.cachedScreenImage = null; // 全屏图 (用于局部截图)
        this.cachedWindows = [];       // 窗口列表 (用于匹配)
        this.dpr = 1;                  // 仅用于按物理分辨率请求缩略图
        this.scale = 1;                // CSS 像素 -> 实际图像像素 的换算比例
        this.screenImageSize = { width: 0, height: 0 };
        this.targetDisplay = null;     // 本次截图的目标显示器（鼠标所在屏幕）
        this.platform = os.platform();
        // 临时目录使用系统 temp，避免打包后写入应用安装目录
        this.tempDir = path.join(app.getPath('temp'), 'chatask');
        if (!fs.existsSync(this.tempDir)) fs.mkdirSync(this.tempDir, { recursive: true });
    }

    /**
     * 创建截图覆盖层窗口
     * @param {string} base64Image 目标显示器的全屏图
     * @param {Electron.Display} display 覆盖层要铺满的显示器
     */
    createOverlay(base64Image, display) {
        const target = display || screen.getPrimaryDisplay();
        const { x, y, width, height } = target.bounds;
        console.log(`创建截图覆盖层窗口... (显示器 ${target.id}: ${width}x${height} @${x},${y}, 缩放 ${target.scaleFactor})`);
        const overlay = new BrowserWindow({
            x, y, width, height,
            transparent: true,
            frame: false,
            hasShadow: false,
            skipTaskbar: true,
            alwaysOnTop: true,
            focusable: true,
            resizable: false,
            movable: false,
            webPreferences: {
                nodeIntegration: false,
                contextIsolation: true,
                preload: path.join(__dirname, '../../preload/index.js')
            }
        });
        overlay.setIgnoreMouseEvents(false);
        overlay.setAlwaysOnTop(true, 'screen-saver');

        overlay.loadFile(OVERLAY_HTML_PATH)
            .then(() => {
                console.log('✅ HTML加载成功');
                overlay.webContents.executeJavaScript(`
                    (function() {
                        try {
                            window.initOverlay('${base64Image}', ${this.scale});
                            console.log('✅ 覆盖层初始化成功');
                        } catch (e) {
                            console.error('❌ 覆盖层初始化失败:', e);
                        }
                    })();
                `);
                overlay.show();
                overlay.focus();
            })
            .catch(err => {
                console.error('❌ HTML加载失败:', err);
            });

        overlay.on('closed', () => {
            this.overlay = null;
            console.log('截图覆盖层窗口已关闭');
        });

        return overlay;
    }

    /**
     * 开始双截图流程
     */
    async startDoubleScreenshot() {
        // 以鼠标所在显示器为目标：多显示器下每个屏幕可能有不同的缩放比例，
        // 覆盖层、全屏图、换算比例都必须基于同一块显示器
        const cursor = screen.getCursorScreenPoint();
        const display = screen.getDisplayNearestPoint(cursor) || screen.getPrimaryDisplay();
        this.targetDisplay = display;
        const { width, height } = display.bounds;
        this.dpr = display.scaleFactor;

        console.log(`[screenshot] 开始双截图，显示器: ${display.id} 屏幕尺寸: ${width}x${height}, DPR: ${this.dpr}`);

        try {
            // 1. 获取目标显示器截图 (用于局部截图和遮罩背景)
            const screenSources = await desktopCapturer.getSources({
                types: ['screen'],
                thumbnailSize: { width: width * this.dpr, height: height * this.dpr }
            });
            if (screenSources.length === 0) throw new Error('无法获取屏幕截图');
            // 按 display_id 精确取目标显示器的源，取不到时退回第一个（单显示器场景等价）
            const screenSource = screenSources.find(s => String(s.display_id) === String(display.id)) || screenSources[0];
            this.cachedScreenImage = screenSource.thumbnail.toPNG();

            // 以实际图片尺寸反推换算比例，避免依赖 scaleFactor 造成坐标重复换算
            const screenMeta = await sharp(this.cachedScreenImage).metadata();
            this.screenImageSize = { width: screenMeta.width, height: screenMeta.height };
            this.scale = screenMeta.width / width;
            console.log(`[screenshot] 全屏图尺寸: ${screenMeta.width}x${screenMeta.height}, 换算比例: ${this.scale}`);

            // 2. 获取所有窗口的高清缩略图 (用于后续匹配)
            this.cachedWindows = await this.getAllWindows({ width: width * 1.5, height: height * 1.5 });
            console.log(`[screenshot] 已缓存 ${this.cachedWindows.length} 个窗口的高清缩略图`);

            // 3. 创建覆盖层 (铺满目标显示器)
            this.overlay = this.createOverlay(this.cachedScreenImage.toString('base64'), display);

        } catch (error) {
            console.error(`[screenshot] 启动双截图失败: ${error.message}`);
            this.closeOverlay();
        }
    }

    /**
   * 捕获截图数据（返回Buffer，供主进程调用模型识别）
   * @param {{x:number, y:number, width:number, height:number}} region 遮罩层选区，单位 CSS 像素
   */
  async captureScreenshotData(region) {
    try {
      const display = this.targetDisplay || screen.getPrimaryDisplay();
      // 选区是覆盖层窗口内的局部 CSS 坐标，换成全局坐标后转成原生工具的虚拟坐标做命中测试
      const globalPoint = {
        x: display.bounds.x + region.x + region.width / 2,
        y: display.bounds.y + region.y + region.height / 2
      };
      const nativePoint = this.dipToNativePoint(globalPoint);

      console.log(`[screenshot] 开始处理截图 (平台: ${this.platform}, 显示器: ${display.id}, 换算比例: ${this.scale})...`);
      this.closeOverlay();

      // 局部截图
      const localImageBuffer = await sharp(this.cachedScreenImage)
        .extract(this.getPhysicalRegion(region))
        .png()
        .toBuffer();
      console.log('[screenshot] ✅ 局部截图完成');

      // 整窗截图
      let fullWindowBuffer = null;
      let windowName = 'Unknown';
      let isWindowCaptured = false;

      if (this.platform === 'win32') {
        const result = await this.handleWindowsScreenshot(nativePoint.x, nativePoint.y, display);
        if (result) {
          fullWindowBuffer = result.buffer;
          windowName = result.name;
          isWindowCaptured = true;
        }
      } else if (this.platform === 'darwin') {
        const result = await this.captureActiveWindowMac();
        if (result) {
          fullWindowBuffer = result.buffer;
          windowName = result.name;
          isWindowCaptured = true;
        }
      }

      if (!isWindowCaptured) {
        console.log('[screenshot] ⚠️ 截图不在程序窗口内，返回全屏截图');
        fullWindowBuffer = this.cachedScreenImage;
        windowName = 'FullScreen_Fallback';
      }

      return { localImageBuffer, fullWindowBuffer, region, windowName };
    } catch (error) {
      console.error(`[screenshot] ❌ 截图失败: ${error.message}`);
      this.closeOverlay();
      throw error;
    }
  }

    /**
     * 全局 DIP 坐标 -> win_api_tool 使用的虚拟坐标。
     * win_api_tool.exe 没有 DPI 感知声明，Windows 会按“系统 DPI”（主显示器缩放比）虚拟化整个桌面：
     * 虚拟坐标 = 物理坐标 / 主显示器缩放比。
     * 注意：混合缩放的多显示器下，副屏 DIP 与虚拟坐标并不相等，必须先经物理坐标换算。
     */
    dipToNativePoint(point) {
        const dip = { x: Math.round(point.x), y: Math.round(point.y) };
        if (this.platform !== 'win32' || typeof screen.dipToScreenPoint !== 'function') return dip;
        try {
            const primaryScale = screen.getPrimaryDisplay().scaleFactor || 1;
            const physical = screen.dipToScreenPoint(dip);
            return {
                x: Math.round(physical.x / primaryScale),
                y: Math.round(physical.y / primaryScale)
            };
        } catch (err) {
            console.error(`[screenshot] DIP->物理坐标换算失败: ${err.message}`);
            return dip;
        }
    }

    /**
     * win_api_tool 返回的虚拟坐标矩形 -> 目标显示器内的局部 DIP 坐标（用于在截图上裁剪）
     */
    nativeRectToLocalRect(rect, display) {
        let left = rect.x;
        let top = rect.y;
        let right = rect.x + rect.w;
        let bottom = rect.y + rect.h;

        if (this.platform === 'win32' && typeof screen.screenToDipPoint === 'function') {
            try {
                const primaryScale = screen.getPrimaryDisplay().scaleFactor || 1;
                const p1 = screen.screenToDipPoint({ x: Math.round(left * primaryScale), y: Math.round(top * primaryScale) });
                const p2 = screen.screenToDipPoint({ x: Math.round(right * primaryScale), y: Math.round(bottom * primaryScale) });
                left = p1.x;
                top = p1.y;
                right = p2.x;
                bottom = p2.y;
            } catch (err) {
                console.error(`[screenshot] 虚拟坐标->DIP 换算失败: ${err.message}`);
            }
        }

        return {
            x: left - display.bounds.x,
            y: top - display.bounds.y,
            width: right - left,
            height: bottom - top
        };
    }

    /**
     * 把 CSS 像素选区换算为实际图像像素区域（全流程只换算一次，并做边界收敛）
     */
    getPhysicalRegion(region) {
        const scale = this.scale || 1;
        const imgW = this.screenImageSize.width || Number.MAX_SAFE_INTEGER;
        const imgH = this.screenImageSize.height || Number.MAX_SAFE_INTEGER;

        const left = Math.min(Math.max(0, Math.round(region.x * scale)), Math.max(0, imgW - 1));
        const top = Math.min(Math.max(0, Math.round(region.y * scale)), Math.max(0, imgH - 1));
        const width = Math.min(Math.max(1, Math.round(region.width * scale)), Math.max(1, imgW - left));
        const height = Math.min(Math.max(1, Math.round(region.height * scale)), Math.max(1, imgH - top));

        return { left, top, width, height };
    }

    // ==========================================
    // Windows 专用处理逻辑 (合并自 windowUtils)
    // ==========================================
    async handleWindowsScreenshot(nativeX, nativeY, display) {
        // 1. 调用 exe 获取所有窗口信息
        const winToolPath = getResourcePath('native', 'win_api_tool.exe');
        if (!fs.existsSync(winToolPath)) {
            console.error(`[screenshot] ❌ 找不到原生工具: ${winToolPath}`);
            return null;
        }
        const targetDisplay = display || this.targetDisplay || screen.getPrimaryDisplay();
        const queryX = Math.round(nativeX);
        const queryY = Math.round(nativeY);

        return new Promise((resolve) => {
            execFile(winToolPath, [queryX.toString(), queryY.toString()], async (error, stdout, stderr) => {
                if (error) {
                    console.error(`[screenshot] 执行原生工具失败: ${error.message}`);
                    return resolve(null);
                }

                let windowData;
                try {
                    windowData = JSON.parse(stdout.trim());
                } catch (e) {
                    console.error(`[screenshot] 解析 JSON 失败: ${stdout}`, e);
                    return resolve(null);
                }

                if (!windowData || windowData.hwnd === 0) {
                    console.warn(`[screenshot] ⚠️ 原生工具未找到窗口`);
                    return resolve(null);
                }

                console.log(`[screenshot] ✅ 原生工具返回目标: ${windowData.title} (HWND: ${windowData.hwnd})`);

                // 2. 日志：打印 win_api_tool 获取到的所有窗口 (模拟遍历，实际 exe 只返回点击处的，这里仅打印目标)
                // 如果需要打印所有，需要修改 exe 逻辑，这里假设只打印命中的目标作为代表
                // 注意：desktopCapturer 会返回所有窗口，我们在下面打印它

                // 3. 日志：打印 desktopCapturer 捕获的当前激活窗口
                // 注意：desktopCapturer 返回的顺序通常第一个是桌面或当前激活窗口，这里简单打印前几个
                if (this.cachedWindows.length > 0) {
                    const activeCandidate = this.cachedWindows[0];
                    console.log(`[screenshot] 🖥️ desktopCapturer 捕获的首个窗口: ${activeCandidate.name} (ID: ${activeCandidate.id})`);
                }

                // 4. 坐标换算：原生工具返回虚拟坐标矩形，先转回 DIP 并换成目标显示器内的局部坐标
                const localRect = this.nativeRectToLocalRect(windowData.rect, targetDisplay);
                const safeX = Math.max(0, localRect.x);
                const safeY = Math.max(0, localRect.y);
                const safeW = Math.max(1, localRect.width);
                const safeH = Math.max(1, localRect.height);

                console.log(`[screenshot] 窗口区域: 原生(${windowData.rect.x}, ${windowData.rect.y}, ${windowData.rect.w}x${windowData.rect.h}) -> 显示器内(${safeX}, ${safeY}, ${safeW}x${safeH})`);

                // 5. 匹配 desktopCapturer 的源
                const target = this.cachedWindows.find(source => {
                    const name = (source.name || "").toLowerCase();
                    const title = (windowData.title || "").toLowerCase();
                    if (name.includes('chatask') || name.includes('electron')) return false;
                    return name.includes(title) || title.includes(name) || name === title;
                });

                if (target) {
                    console.log(`[screenshot] ✅ 匹配成功: 使用 desktopCapturer 的缩略图 - ${target.name}`);
                    
                    // 直接使用 desktopCapturer 返回的 thumbnail (已经是高清缩略图)
                    // 注意：如果 thumbnail 是空的，回退到裁剪全屏图
                    if (target.thumbnail && !target.thumbnail.isEmpty()) {
                        return resolve({
                            name: target.name,
                            buffer: target.thumbnail.toPNG()
                        });
                    }
                }

                // 6. 如果 desktopCapturer 没匹配到，回退到裁剪全屏图 (原逻辑)
                // 此时坐标已换算到目标显示器内的局部 CSS 像素，交由 getPhysicalRegion 统一换算成图像像素
                console.log(`[screenshot] ⚠️ 未匹配到 desktopCapturer 源，回退到裁剪全屏图`);

                try {
                    const buffer = await sharp(this.cachedScreenImage)
                        .extract(this.getPhysicalRegion({ x: safeX, y: safeY, width: safeW, height: safeH }))
                        .png()
                        .toBuffer();
                    resolve({ name: windowData.title, buffer: buffer });
                } catch (cropError) {
                    console.error(`[screenshot] ❌ 裁剪全屏图失败: ${cropError.message}`);
                    resolve(null);
                }
            });
        });
    }

    /**
     * macOS 专用：截取当前激活窗口
     */
    captureActiveWindowMac() {
        return new Promise((resolve) => {
            const tempPath = path.join(this.tempDir, 'mac_active_window.png');
            
            // 获取窗口名
            const script = `
                tell application "System Events"
                    set frontApp to first application process whose frontmost is true
                    set windowName to name of frontApp
                end tell
                return windowName
            `;

            exec(`osascript -e '${script}'`, (err, stdout) => {
                let name = 'Active Window';
                if (!err && stdout) name = stdout.trim();

                // 截图命令: -o (无阴影), -C (无光标), -w (窗口模式), -T0 (无延时)
                // 注意：-w 模式下，如果鼠标不动，通常会截取最前面的窗口
                const captureCmd = `screencapture -o -C -w -T0 ${tempPath}`;
                
                exec(captureCmd, (captureErr) => {
                    if (captureErr) {
                        console.error('[screenshot] macOS 截图命令失败:', captureErr);
                        resolve(null);
                    } else {
                        setTimeout(() => {
                            if (fs.existsSync(tempPath)) {
                                const buffer = fs.readFileSync(tempPath);
                                resolve({ name: name, buffer: buffer });
                            } else {
                                resolve(null);
                            }
                        }, 500);
                    }
                });
            });
        });
    }

    /**
     * 获取所有可见窗口
     */
    async getAllWindows(thumbnailSize = { width: 200, height: 200 }) {
        try {
            const sources = await desktopCapturer.getSources({
                types: ['window'],
                thumbnailSize: thumbnailSize
            });
            const validWindows = sources.filter(source => {
                const hasName = source.name && source.name.length > 0;
                const hasThumbnail = source.thumbnail && !source.thumbnail.isEmpty();
                return hasName && hasThumbnail;
            });
            return validWindows;
        } catch (error) {
            console.error(`[screenshot] 获取窗口列表失败: ${error.message}`);
            return [];
        }
    }

    /**
     * 保存图片到根目录
     */
    saveImageToRoot(imageBuffer, windowName) {
        try {
            const rootDir = path.join(__dirname, '../../..');
            const safeName = windowName.replace(/[\\/:*?"<>|]/g, '_');
            const timestamp = new Date().getTime();
            const fileName = `${timestamp}_${safeName}.png`;
            const filePath = path.join(rootDir, fileName);
            fs.writeFileSync(filePath, imageBuffer);
            console.log(`[screenshot] 💾 整窗截图已保存至: ${filePath}`);
        } catch (err) {
            console.error(`[screenshot] ❌ 保存图片失败: ${err.message}`);
        }
    }

    /**
     * 关闭覆盖层
     */
    closeOverlay() {
        if (this.overlay) {
            this.overlay.close();
            this.overlay = null;
        }
    }
}

module.exports = ScreenshotUtils;