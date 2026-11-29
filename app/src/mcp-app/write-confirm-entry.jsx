import React from 'react';
import { createRoot } from 'react-dom/client';
import { McpHostProvider } from './McpHostProvider';
import { WriteConfirmApp } from './WriteConfirmApp';
import './write-confirm.css';

createRoot(document.getElementById('root')).render(
  <McpHostProvider appInfo={{ name: 'money-flow-write-confirm', version: '1.0.0' }} capabilities={{}}>
    <WriteConfirmApp />
  </McpHostProvider>,
);
