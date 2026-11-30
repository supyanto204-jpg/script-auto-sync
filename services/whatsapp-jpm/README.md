# WhatsApp JPM service

The original ResBot JPM 2.4.1 ZIP was inspected. Its source is prepared for import into `app/`, with the original plugins retained and these changes planned/applied in the prepared patch: group blacklist commands, default 100-member minimum, JSON configuration overlay, and configurable conservative send delay.

**Import status:** the source archive has not yet been committed to this repository. Do not run the installer until `source/resbot-jpm-master.tar.gz` is present.

After the archive is committed:
```sh
sh services/whatsapp-jpm/install.sh
```

Edit `app/config.json`; start in development mode first. Keep session files and credentials out of Git. No account rotation or parallel broadcast mechanism is included.
