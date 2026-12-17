// src/main/windows/mainWindow.js
const { BrowserWindow, Menu, nativeImage, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const { getResourcePath } = require('../utils/resourcePath');

function createAppIcon() {
  const icon48 = getResourcePath('resource', 'desk_icon48.png');
  const icon128 = getResourcePath('resource', 'desk_icon128.png');
  const icon256 = getResourcePath('resource', 'desk_icon256.png');

  const image = nativeImage.createEmpty();

  if (fs.existsSync(icon48)) {
    image.addRepresentation({ scaleFactor: 1, width: 48, height: 48, dataURL: nativeImage.createFromPath(icon48).toDataURL() });
  }
  if (fs.existsSync(icon128)) {
    image.addRepresentation({ scaleFactor: 1, width: 128, height: 128, dataURL: nativeImage.createFromPath(icon128).toDataURL() });
  }
  if (fs.existsSync(icon256)) {
    image.addRepresentation({ scaleFactor: 1, width: 256, height: 256, dataURL: nativeImage.createFromPath(icon256).toDataURL() });
  }

  return image;
}

function createMainWindow() {
  // 按当前显示器工作区收敛尺寸：小屏/高缩放下固定 1200x700 会超出可视区域
  const { workArea } = screen.getPrimaryDisplay();
  const width = Math.min(1200, workArea.width);
  const height = Math.min(700, workArea.height);
  const win = new BrowserWindow({
    width,
    height,
    icon: createAppIcon(),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, '../../preload/index.js')
    }
  });
  Menu.setApplicationMenu(null);
  if (process.env.NODE_ENV === 'development') {
    win.loadURL('http://localhost:5173');
    win.webContents.openDevTools();
  } else {
    win.loadFile(path.join(__dirname, '../../renderer/index.html'));
  }
  return win;
}

module.exports = { createMainWindow };
