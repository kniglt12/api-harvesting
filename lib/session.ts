import axios from 'axios';

export interface SessionConfig {
  baseUrl: string;
  token?: string;
  headers?: Record<string, string>;
}

export class ApiSession {
  private config: SessionConfig;

  constructor(config: SessionConfig) {
    this.config = config;
  }

  async login(endpoint: string, credentials: any): Promise<void> {
    const url = this.config.baseUrl + endpoint;
    const response = await axios.post(url, credentials);
    
    // 自动推断 Token 字段 (通用逻辑)
    const token = response.data.token || response.data.accessToken || response.data.data?.token;
    if (token) {
      this.config.token = token;
      console.log('Login successful! Token acquired.');
    }
  }

  async probe(endpoint: string): Promise<number> {
    try {
      const url = this.config.baseUrl + endpoint;
      const res = await axios({
        method: 'GET',
        url,
        headers: {
          ...this.config.headers,
          'Authorization': this.config.token ? `Bearer ${this.config.token}` : ''
        },
        timeout: 5000
      });
      return res.status;
    } catch (error: any) {
      return error.response?.status || 500;
    }
  }

  getHeaders() {
    return {
      ...this.config.headers,
      'Authorization': this.config.token ? `Bearer ${this.config.token}` : ''
    };
  }
}
